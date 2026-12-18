'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');
const Tariff = require('../../lib/tariff');

const ENDPOINT_ID = 1;
const STORE_RAW_PULSES = 'raw_pulses';
// { day: 'YYYY-MM-DD', baselinePulses: impulsions au premier relevé du jour }
const STORE_COST_STATE = 'cost_state';
// { month: 'YYYY-MM', closed: coût des journées closes du mois } (même format que le ZLinky)
const STORE_MONTH_STATE = 'month_cost_state';

const COST_CAPABILITIES = [
  'measure_daily_cost_capability',
  'measure_yesterday_cost_capability',
  'measure_month_cost_capability',
  'measure_last_month_cost_capability',
];
const WATER_CAPABILITIES = ['meter_water'];
const GAS_CAPABILITIES = ['meter_gas', 'gas_energy_capability'];

const DEFAULT_PULSES_PER_M3 = 1000;
const DEFAULT_GAS_CONVERSION_FACTOR = 11.2;
// Le ZiPulses est endormi et ne remonte des relevés qu'à la consommation: on recalcule le coût
// périodiquement à partir du dernier relevé connu, pour figer la veille peu après minuit et
// compter la part d'abonnement même sans consommation.
const COST_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

class ZiPulsesDevice extends ZigBeeDevice {
  async onNodeInit({ zclNode }) {
    const endpoint = zclNode.endpoints[ENDPOINT_ID];
    if (!endpoint) {
      throw new Error(`ZiPulses endpoint ${ENDPOINT_ID} was not found`);
    }

    this._metering = endpoint.clusters[CLUSTER.METERING.NAME];
    this._temperature = endpoint.clusters[CLUSTER.TEMPERATURE_MEASUREMENT.NAME];
    this._power = endpoint.clusters[CLUSTER.POWER_CONFIGURATION.NAME];

    if (!this._metering) {
      throw new Error('ZiPulses Simple Metering cluster (0x0702) was not found');
    }

    this._metering.on('attr.currentSummationDelivered', value => {
      this._handlePulseReport(value).catch(err => this.error(err));
    });

    if (this._temperature) {
      this._temperature.on('attr.measuredValue', value => {
        this._handleTemperatureReport(value).catch(err => this.error(err));
      });
    }

    if (this._power) {
      this._power.on('attr.batteryPercentageRemaining', value => {
        this._handleBatteryReport(value).catch(err => this.error(err));
      });
    }

    // Appareils appairés avant l'ajout du coût: ajoute les capabilities manquantes, puis
    // applique le type de compteur (eau ou gaz).
    await this._ensureCapabilities(COST_CAPABILITIES);
    await this._applyMeterType(this._getMeterType());

    // Recalculate the meter capabilities from a previously stored raw pulse count. This does
    // not initiate Zigbee communication, so it is safe for this sleepy end device.
    const storedPulses = this.getStoreValue(STORE_RAW_PULSES);
    if (storedPulses !== null && storedPulses !== undefined) {
      await this._updatePulseCapabilities(storedPulses);
    }

    if (this._costTimer) this.homey.clearInterval(this._costTimer);
    this._costTimer = this.homey.setInterval(() => {
      this._refreshCost().catch(err => this.error(err));
    }, COST_REFRESH_INTERVAL_MS);

    this.log('ZiPulses driver ready; waiting for reports from the device');
  }

  async onEndDeviceAnnounce() {
    super.onEndDeviceAnnounce();

    // ZiPulses is sleepy. When it announces itself, it is temporarily awake, so this
    // is the best time to try one compact refresh. Failures are harmless because the
    // normal attribute reports remain the primary data path.
    await this._refreshWhileAwake();
  }

  async onUninit() {
    this._clearCostTimer();
    if (typeof super.onUninit === 'function') await super.onUninit();
  }

  onDeleted() {
    this._clearCostTimer();
    if (typeof super.onDeleted === 'function') super.onDeleted();
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    if (changedKeys.includes('pulses_per_m3')) {
      const pulsesPerM3 = Number(newSettings.pulses_per_m3);
      if (!Number.isFinite(pulsesPerM3) || pulsesPerM3 <= 0) {
        throw new Error('Pulses per m³ must be greater than 0 / Le nombre d\'impulsions par m³ doit être supérieur à 0');
      }
    }

    if (changedKeys.includes('gas_conversion_factor')) {
      const factor = Number(newSettings.gas_conversion_factor);
      if (!Number.isFinite(factor) || factor <= 0) {
        throw new Error('The gas conversion factor must be greater than 0 / Le facteur de conversion du gaz doit être supérieur à 0');
      }
    }

    if (changedKeys.includes('meter_type')) {
      await this._applyMeterType(newSettings.meter_type);
    }

    // getSettings() renvoie encore les anciennes valeurs pendant onSettings: on passe les nouvelles
    const storedPulses = this.getStoreValue(STORE_RAW_PULSES);
    if (storedPulses !== null && storedPulses !== undefined) {
      await this._updatePulseCapabilities(storedPulses, newSettings);
    }
  }

  async _handlePulseReport(rawValue) {
    const pulses = this._toFiniteNumber(rawValue);
    if (pulses === null || pulses < 0) {
      this.warn('Ignored invalid ZiPulses pulse value:', rawValue);
      return;
    }

    await this.setStoreValue(STORE_RAW_PULSES, pulses);
    await this._updatePulseCapabilities(pulses);
    this.log(`Pulse count: ${pulses}; volume: ${pulses / this._getPulsesPerM3()} m³ (${this._getMeterType()})`);
  }

  async _updatePulseCapabilities(pulses, explicitSettings) {
    const settings = explicitSettings || this.getSettings();
    const pulsesPerM3 = this._getPulsesPerM3(settings);
    const volumeM3 = pulses / pulsesPerM3;
    const values = { measure_pulses: pulses };

    if (this._getMeterType(settings) === 'gas') {
      values.meter_gas = volumeM3;
      values.gas_energy_capability = Math.round(volumeM3 * this._getGasConversionFactor(settings) * 1000) / 1000;
    } else {
      values.meter_water = volumeM3;
    }

    await Promise.all(Object.entries(values)
      .filter(([capability, value]) => this.hasCapability(capability) && this.getCapabilityValue(capability) !== value)
      .map(([capability, value]) => this.setCapabilityValue(capability, value)));

    await this._updateCost(pulses, settings);
  }

  // Ajoute les capabilities absentes (appareils appairés avec une version précédente)
  async _ensureCapabilities(capabilities) {
    for (const capability of capabilities) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability)
          .catch(err => this.error(`addCapability(${capability}) failed: ${err && err.message ? err.message : err}`));
      }
    }
  }

  // Eau: meter_water. Gaz: meter_gas (m³) et gas_energy_capability (kWh).
  async _applyMeterType(meterType) {
    const gas = meterType === 'gas';
    const wanted = gas ? GAS_CAPABILITIES : WATER_CAPABILITIES;
    const unwanted = gas ? WATER_CAPABILITIES : GAS_CAPABILITIES;

    await this._ensureCapabilities(wanted);
    for (const capability of unwanted) {
      if (this.hasCapability(capability)) {
        await this.removeCapability(capability)
          .catch(err => this.error(`removeCapability(${capability}) failed: ${err && err.message ? err.message : err}`));
      }
    }
  }

  // Recalcul périodique du coût à partir du dernier relevé connu (aucun échange Zigbee)
  async _refreshCost() {
    const storedPulses = this._toFiniteNumber(this.getStoreValue(STORE_RAW_PULSES));
    if (storedPulses === null) return;
    await this._updateCost(storedPulses, this.getSettings());
  }

  // Les relevés et le recalcul périodique peuvent se croiser: on sérialise les calculs pour ne
  // jamais clore deux fois la même journée.
  _updateCost(pulses, settings) {
    const run = () => this._doUpdateCost(pulses, settings)
      .catch(err => this.error(`_updateCost failed: ${err && err.message ? err.message : err}`));
    this._costQueue = (this._costQueue || Promise.resolve()).then(run);
    return this._costQueue;
  }

  // Coût du jour: volume consommé depuis le premier relevé du jour, valorisé au prix unitaire
  // (€/m³ pour l'eau, €/kWh pour le gaz après conversion), plus la part journalière de
  // l'abonnement. Même logique que le ZLinky (lib/tariff.js).
  async _doUpdateCost(pulses, settings) {
    if (!this.hasCapability('measure_daily_cost_capability')) return;

    const dayKey = Tariff.localDayKey(new Date(), this.homey.clock.getTimezone());
    let state = this._costState || this.getStoreValue(STORE_COST_STATE);

    if (!state || !state.day || !Number.isFinite(state.baselinePulses)) {
      state = { day: dayKey, baselinePulses: pulses };
      await this._persistCostState(state);
      this.log(`[COST] Référence initialisée pour le ${dayKey} (${pulses} impulsions)`);
    } else if (state.day !== dayKey) {
      // Passage de minuit: on fige le coût de la veille puis on repart de zéro
      const closingCost = this._computeDailyCost(state, pulses, settings);
      await this._closeDayIntoMonth(state.day, closingCost, dayKey);
      state = { day: dayKey, baselinePulses: pulses };
      await this._persistCostState(state);
      if (this.hasCapability('measure_yesterday_cost_capability')) {
        await this.setCapabilityValue('measure_yesterday_cost_capability', closingCost);
      }
      this.log(`[COST] Changement de jour -> ${dayKey}, coût de la veille figé à ${closingCost}€`);
    } else if (pulses < state.baselinePulses) {
      // Compteur d'impulsions remis à zéro (pile changée, réappairage): on repart du relevé courant
      state = { day: state.day, baselinePulses: pulses };
      await this._persistCostState(state);
      this.log('[COST] Référence recalée (compteur d\'impulsions en recul)');
    }

    const todayCost = this._computeDailyCost(state, pulses, settings);
    await this.setCapabilityValue('measure_daily_cost_capability', todayCost);

    if (this.hasCapability('measure_month_cost_capability')) {
      const monthState = await this._getMonthState(dayKey);
      await this.setCapabilityValue('measure_month_cost_capability', Tariff.monthToDateCost(monthState, dayKey, todayCost));
    }
  }

  // Renvoie null si ni prix unitaire ni abonnement ne sont renseignés (la tuile affiche '-')
  _computeDailyCost(state, pulses, settings) {
    const unitPrice = this._toNonNegativeNumber(settings.price_unit);
    const subscription = Tariff.dailySubscriptionCost(settings.price_subscription_monthly, state.day);
    if (unitPrice === 0 && subscription === 0) return null;

    const volumeM3 = Math.max(0, pulses - state.baselinePulses) / this._getPulsesPerM3(settings);
    const billedQuantity = this._getMeterType(settings) === 'gas'
      ? volumeM3 * this._getGasConversionFactor(settings)
      : volumeM3;

    return Math.round((billedQuantity * unitPrice + subscription) * 100) / 100;
  }

  async _persistCostState(state) {
    this._costState = state;
    await this.setStoreValue(STORE_COST_STATE, state)
      .catch(err => this.error(`persist cost_state failed: ${err && err.message ? err.message : err}`));
  }

  async _getMonthState(dayKey) {
    let monthState = this._monthState || this.getStoreValue(STORE_MONTH_STATE);
    if (!monthState || !monthState.month) {
      monthState = { month: String(dayKey).slice(0, 7), closed: 0 };
      await this.setStoreValue(STORE_MONTH_STATE, monthState).catch(this.error);
    }
    this._monthState = monthState;
    return monthState;
  }

  // Ajoute la journée close au cumul du mois; au changement de mois, publie le coût du mois
  // écoulé et repart de zéro.
  async _closeDayIntoMonth(closedDayKey, closingCost, newDayKey) {
    const current = await this._getMonthState(closedDayKey);
    const { state, lastMonthCost } = Tariff.closeDayIntoMonth(current, closedDayKey, closingCost, newDayKey);
    this._monthState = state;
    await this.setStoreValue(STORE_MONTH_STATE, state).catch(this.error);
    if (lastMonthCost !== null && this.hasCapability('measure_last_month_cost_capability')) {
      await this.setCapabilityValue('measure_last_month_cost_capability', lastMonthCost);
      this.log(`[COST] Mois ${closedDayKey.slice(0, 7)} clos à ${lastMonthCost}€`);
    }
  }

  _clearCostTimer() {
    if (this._costTimer) {
      this.homey.clearInterval(this._costTimer);
      this._costTimer = null;
    }
  }

  async _handleTemperatureReport(rawValue) {
    const raw = this._toFiniteNumber(rawValue);
    if (raw === null || raw === -32768) return; // Zigbee invalid-value marker

    const celsius = raw / 100;
    await this.setCapabilityValue('measure_temperature', celsius);
  }

  async _handleBatteryReport(rawValue) {
    const raw = this._toFiniteNumber(rawValue);
    if (raw === null || raw === 0xFF) return; // Zigbee unknown-value marker

    // Zigbee Power Configuration reports BatteryPercentageRemaining in 0.5% units.
    const percent = Math.max(0, Math.min(100, raw / 2));
    await this.setCapabilityValue('measure_battery', percent);
  }

  async _refreshWhileAwake() {
    try {
      const result = await this._metering.readAttributes(['currentSummationDelivered']);
      if (result && result.currentSummationDelivered !== undefined) {
        await this._handlePulseReport(result.currentSummationDelivered);
      }
    } catch (err) {
      this.debug('Metering refresh skipped/failed:', err.message);
    }

    if (this._temperature) {
      try {
        const result = await this._temperature.readAttributes(['measuredValue']);
        if (result && result.measuredValue !== undefined) {
          await this._handleTemperatureReport(result.measuredValue);
        }
      } catch (err) {
        this.debug('Temperature refresh skipped/failed:', err.message);
      }
    }

    if (this._power) {
      try {
        const result = await this._power.readAttributes(['batteryPercentageRemaining']);
        if (result && result.batteryPercentageRemaining !== undefined) {
          await this._handleBatteryReport(result.batteryPercentageRemaining);
        }
      } catch (err) {
        this.debug('Battery refresh skipped/failed:', err.message);
      }
    }
  }

  _getPulsesPerM3(settings) {
    const configured = Number((settings || this.getSettings()).pulses_per_m3);
    if (Number.isFinite(configured) && configured > 0) return configured;
    return DEFAULT_PULSES_PER_M3;
  }

  _getMeterType(settings) {
    return (settings || this.getSettings()).meter_type === 'gas' ? 'gas' : 'water';
  }

  _getGasConversionFactor(settings) {
    const configured = Number((settings || this.getSettings()).gas_conversion_factor);
    if (Number.isFinite(configured) && configured > 0) return configured;
    return DEFAULT_GAS_CONVERSION_FACTOR;
  }

  _toNonNegativeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  _toFiniteNumber(value) {
    if (typeof value === 'bigint') {
      const asNumber = Number(value);
      return Number.isSafeInteger(asNumber) ? asNumber : null;
    }

    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }

    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
  }
}

module.exports = ZiPulsesDevice;
