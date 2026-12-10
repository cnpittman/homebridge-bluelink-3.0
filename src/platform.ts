import {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
  Characteristic,
} from 'homebridge';
import BlueLinky from 'bluelinky';
import { Vehicle } from 'bluelinky/dist/vehicles/vehicle';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { VehicleAccessory } from './platformAccessory';
import { HyundaiConfig } from './config';
import { brandName } from './util';

// Backs off the same way status polling does: a minute, doubling to an hour.
const INITIAL_LOGIN_RETRY_MS = 1000 * 60;
const MAX_LOGIN_RETRY_MS = 1000 * 60 * 60;

export class HyundaiPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // this is used to track restored cached accessories
  public readonly config: HyundaiConfig;
  public readonly accessories: PlatformAccessory[] = [];

  constructor(
    public readonly log: Logger,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;
    this.config = <HyundaiConfig>config;
    // When this event is fired it means Homebridge has restored all cached accessories from disk.
    // Dynamic Platform plugins should only register new accessories after this event was fired,
    // in order to ensure they weren't added to homebridge already. This event can also be used
    // to start discovery of new accessories.
    this.api.on('didFinishLaunching', () => {
      log.debug('Executed didFinishLaunching callback');
      // run the method to discover / register your devices as accessories
      try {
        this.discoverDevices();
      } catch (e) {
        log.error('discoverDevices Error', e);
      }
    });
  }

  /**
   * This function is invoked when homebridge restores cached accessories from disk at startup.
   * It should be used to setup event handlers for characteristics and update respective values.
   */
  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loading accessory from cache:', accessory.displayName);

    // add the restored accessory to the accessories cache so we can track if it has already been registered
    this.accessories.push(accessory);
  }

  /**
   * This is an example method showing how to register discovered accessories.
   * Accessories must only be registered once, previously created accessories
   * must not be registered again to prevent "duplicate UUID" errors.
   */
  discoverDevices(): void {
    // Never log credentials. This used to dump the whole config, which put
    // the account password and the PIN that authorises remote commands into
    // homebridge.log in plain text - and into any log a user shares when
    // asking for help.
    this.log.debug('Hyundai config:', redactCredentials(this.config));

    if (!this.config.credentials) {
      this.log.error(
        'No credentials configured - set them in the Homebridge UI or in ' +
          'config.json before this plugin can do anything.',
      );
      return;
    }
    if (!this.config.vehicles?.length) {
      this.log.error(
        'No vehicles configured - add at least one VIN before this plugin ' +
          'can do anything.',
      );
      return;
    }
    // bluelinky's US client only knows Hyundai's service - Kia runs a
    // separate one in the US - so this pairing otherwise dies on a bare
    // "Constructor kia is not managed". The schema still offers Kia, since
    // bluelinky's European client supports it.
    if (
      this.config.credentials.region === 'US' &&
      this.config.credentials.brand === 'kia'
    ) {
      this.log.error(
        'Kia is not supported in the US region - only Hyundai is. Kia works ' +
          'in Europe; Canada is not currently working for either brand ' +
          '(https://github.com/cnpittman/homebridge-bluelink-3.0/issues/1).',
      );
      return;
    }

    const brand = brandName(this.config.credentials.brand);
    const client = new BlueLinky({
      ...this.config.credentials,
      // Logged in below instead, so the outcome can be read - see attemptLogin.
      autoLogin: false,
    });

    // bluelinky reports a login three different ways depending on region.
    // The US and European clients throw, which bluelinky emits as 'error'
    // and returns. The Canadian client swallows its failure and returns the
    // string "error: ..." - then fetches vehicles with no session, swallows
    // that failure too, and emits 'ready' with an empty list. Judged by the
    // events, a Canadian account that could not sign in looked exactly like
    // one with no cars, and was retried forever. So decide from what login()
    // returns, and take only the vehicle list from the events.
    let vehicles: Vehicle[] = [];
    client.on('ready', ready => {
      vehicles = ready;
    });
    // Handled from login()'s result below. The listener is still needed:
    // emitting 'error' with none attached would throw inside bluelinky.
    client.on('error', () => undefined);

    // Until a login succeeds the cached accessories are in HomeKit with no
    // handlers behind them, so a tap on the lock shows it locking while
    // nothing is sent - and without a retry that lasted until Homebridge
    // restarted. The usual trigger is a Pi that boots faster than the router
    // after a power cut.
    let loginRetryMs = 0;
    const retryLogin = (reason: string): void => {
      loginRetryMs = loginRetryMs
        ? Math.min(loginRetryMs * 2, MAX_LOGIN_RETRY_MS)
        : INITIAL_LOGIN_RETRY_MS;
      this.log.warn(
        `${reason} - retrying in ${Math.round(loginRetryMs / 60000)} min`,
      );
      setTimeout(() => void attemptLogin(), loginRetryMs).unref?.();
    };

    const attemptLogin = async (): Promise<void> => {
      vehicles = [];
      // Never rejects - bluelinky catches internally - but be sure of it.
      const result: unknown = await client.login().catch(error => error);

      // US and Europe: the login threw.
      if (result instanceof Error) {
        if (isLoginRejected(result)) {
          // Retrying cannot fix a wrong password, and repeated failed logins
          // against the account are best avoided.
          this.log.error(
            `${brand} rejected the login - check the username, password ` +
              'and region, then restart Homebridge.',
            result,
          );
          return;
        }
        this.log.error('Client Error', result);
        retryLogin('Login failed');
        return;
      }

      // Canada: the login failed and said so only in its return value.
      if (typeof result === 'string' && result.startsWith('error:')) {
        this.onSwallowedLoginFailure(result, brand, retryLogin);
        return;
      }

      // An account with no vehicles at all is not a state anyone configures
      // a VIN for, so treat it as a bad response and ask again rather than
      // concluding every configured vehicle has gone.
      if (!vehicles.length) {
        retryLogin(`${brand} returned no vehicles for this account`);
        return;
      }
      // One vehicle failing must not stop the rest being set up. A VIN
      // listed twice would otherwise be registered twice under one UUID,
      // which Homebridge refuses.
      const seen = new Set<string>();
      for (const { vin, maxRange } of this.config.vehicles) {
        if (seen.has(vin)) {
          this.log.warn(
            `Vehicle ${vin} is listed more than once - ignoring the repeat`,
          );
          continue;
        }
        seen.add(vin);
        try {
          this.setUpVehicle(client, vin, maxRange);
        } catch (e) {
          this.log.error(`Failed to set up vehicle ${vin}`, e);
        }
      }
    };

    const uuids = (<HyundaiConfig>this.config).vehicles?.map(({ vin }) =>
      this.api.hap.uuid.generate(vin),
    );
    for (const accessory of this.accessories) {
      if (!uuids?.includes(accessory.UUID)) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.log.info(
          'Removing existing accessory from cache:',
          accessory.displayName,
        );
      }
    }

    void attemptLogin();
  }

  // The Canadian client's login failure, which arrives as "error: <reason>"
  // rather than as a thrown error, so isLoginRejected never sees it.
  private onSwallowedLoginFailure(
    result: string,
    brand: string,
    retryLogin: (reason: string) => void,
  ): void {
    const reason = result.replace(/^error:\s*/, '');
    if (isTransientLoginError(reason)) {
      retryLogin(`Could not reach ${brand} (${reason})`);
      return;
    }
    // The server answered and refused. Repeating that on a timer risks
    // locking the account, which Canada's service does after repeated
    // failed sign-ins.
    if (this.config.credentials.region === 'CA') {
      this.log.error(
        `${brand} Canada did not accept the sign-in (${reason}). Its sign-in ` +
          'now requires a device ID and, for a new device, a one-time code ' +
          'sent by email or text. bluelinky, the library this plugin uses ' +
          'outside the US, supports neither, so this is most likely not a ' +
          'problem with your username, password or VIN. Not retrying, to ' +
          'avoid locking the account. Details: ' +
          'https://github.com/cnpittman/homebridge-bluelink-3.0/issues/1',
      );
      return;
    }
    this.log.error(
      `${brand} did not accept the sign-in (${reason}) - check the ` +
        'username, password and region, then restart Homebridge.',
    );
  }

  private setUpVehicle(
    client: BlueLinky,
    vin: string,
    maxRange: number | undefined,
  ): void {
    const uuid = this.api.hap.uuid.generate(vin);
    const existingAccessory = this.accessories.find(
      accessory => accessory.UUID === uuid,
    );
    this.log.debug('Fetching vehicle:', vin);
    const vehicle = findVehicle(client, vin);
    this.log.debug('Vehicle found', vehicle?.vehicleConfig);

    if (!vehicle) {
      if (existingAccessory) {
        // Keep it. This used to unregister the accessory, which deletes it
        // from HomeKit along with its room, scenes and automations - far too
        // much to hang on one response from Hyundai. Taking the VIN out of
        // the config still removes it - see the end of discoverDevices.
        this.log.warn(
          `Vehicle ${vin} was not on the account - leaving its accessory in ` +
            'HomeKit without controls. Remove the VIN from the config to ' +
            'delete it.',
        );
      } else {
        this.log.warn('Vehicle not found', vin);
      }
      return;
    }

    if (existingAccessory) {
      this.log.info(
        'Restoring existing accessory from cache:',
        existingAccessory.displayName,
      );
      existingAccessory.context.device = vehicle.vehicleConfig;
      existingAccessory.context.device.maxRange = maxRange;
      // create the accessory handler for the restored accessory
      // this is imported from `platformAccessory.ts`
      new VehicleAccessory(this, existingAccessory, vehicle);
      // update accessory cache with any changes to the accessory details and information
      this.api.updatePlatformAccessories([existingAccessory]);
      return;
    }

    // the accessory does not yet exist, so we need to create it
    this.log.info('Adding new accessory:', vehicle.nickname());

    // create a new accessory
    const accessory = new this.api.platformAccessory(vehicle.nickname(), uuid);

    // store a copy of the device object in the `accessory.context`
    // the `context` property can be used to store any data about the accessory you may need
    accessory.context.device = vehicle.vehicleConfig;
    accessory.context.device.maxRange = maxRange;

    // create the accessory handler for the newly create accessory
    // this is imported from `platformAccessory.ts`
    new VehicleAccessory(this, accessory, vehicle);

    // link the accessory to your platform
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
      accessory,
    ]);
  }
}

// bluelinky's getVehicle throws when the account has vehicles but not this
// one, rather than returning undefined as its signature says. Thrown inside
// the setup loop, that stopped every vehicle listed after a mistyped VIN.
function findVehicle(client: BlueLinky, vin: string): Vehicle | undefined {
  try {
    return client.getVehicle(vin);
  } catch {
    return undefined;
  }
}

// A 4xx from the login endpoint means Hyundai refused the credentials;
// anything else (no network, DNS, a 5xx, a timeout, rate limiting) can clear
// up by itself.
// bluelinky wraps the HTTP error, so the status is on the original.
function isLoginRejected(error: unknown): boolean {
  const status = (error as { source?: { statusCode?: number } })?.source
    ?.statusCode;
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

// Failures that can clear up by themselves: no network yet, DNS, a dropped
// connection, a timeout, or the server being briefly unavailable. Anything
// else is the server answering and saying no.
function isTransientLoginError(reason: string): boolean {
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up|timed? ?out|Response code (5\d\d|408|429)/i.test(
    reason,
  );
}

function redactCredentials(config: HyundaiConfig): HyundaiConfig {
  const { credentials } = config;
  if (!credentials) {
    return config;
  }
  return {
    ...config,
    credentials: {
      ...credentials,
      password: '***redacted***',
      pin: '***redacted***',
    },
  };
}
