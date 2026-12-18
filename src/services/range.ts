import { HyundaiService, clampPercent } from './base';
import { VehicleStatus } from 'bluelinky/dist/interfaces/common.interfaces';

// HomeKit has no characteristic for distance, so estimated range cannot be
// published as miles. What it does have is relative humidity: a plain 0-100
// percentage that the Home app renders on its own tile, rather than hiding it
// on the accessory's settings page the way it does battery level.
//
// So this reports range as a percentage of the configured maximum - the same
// figure the battery service carries, but somewhere it can actually be seen
// and read by Shortcuts. It is off unless `showRangeSensor` is set, because a
// tile labelled as humidity is a surprising thing to hand someone who did not
// ask for it.
export class Range extends HyundaiService {
  private maxRange?: number;
  private currentRange?: number;
  private hasStatus = false;
  name = 'Range';
  serviceType = 'HumiditySensor';

  initService(): void {
    this.maxRange = this.startingMaxRange;

    const { CurrentRelativeHumidity } = this.Characteristic;
    // Until a status arrives, answer with what HomeKit already had rather
    // than 0% - see cachedValue.
    this.service
      ?.getCharacteristic(CurrentRelativeHumidity)
      .on('get', cb =>
        cb(
          null,
          this.hasStatus
            ? this.rangePct
            : this.cachedValue(CurrentRelativeHumidity, 0),
        ),
      );
  }

  setCurrentState(status: VehicleStatus): void {
    this.hasStatus = true;
    this.currentRange = status.engine?.range;

    // Track the best range seen, so an unset or conservative maxRange still
    // produces a sane percentage instead of pinning at 100.
    if (
      typeof this.currentRange === 'number' &&
      this.currentRange > 0 &&
      (!this.maxRange || this.currentRange > this.maxRange)
    ) {
      this.maxRange = this.currentRange;
      this.rememberMaxRange(this.maxRange);
    }

    this.service?.updateCharacteristic(
      this.Characteristic.CurrentRelativeHumidity,
      this.rangePct,
    );
  }

  // Deliberately range-based only, unlike the battery service, which prefers
  // the HV charge when a vehicle reports one. This tile is about range.
  get rangePct(): number {
    if (!this.maxRange || !this.currentRange) {
      return 0;
    }
    return clampPercent((this.currentRange / this.maxRange) * 100);
  }
}
