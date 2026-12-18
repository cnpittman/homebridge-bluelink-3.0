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
import { brandName, describeError, withTimeout } from './util';

// Backs off the same way status polling does: a minute, doubling to an hour.
const INITIAL_LOGIN_RETRY_MS = 1000 * 60;
const MAX_LOGIN_RETRY_MS = 1000 * 60 * 60;

// bluelinky's HTTP client has no timeout, so a sign-in the server accepted
// and never answered would otherwise be waited on forever - and the retry
// only runs once a sign-in has finished.
const LOGIN_TIMEOUT_MS = 1000 * 60 * 3;

const MAX_UNCLEAR_REFUSALS = 3;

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
    normaliseCredentials(this.config);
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
        log.error('discoverDevices Error', describeError(e));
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
    // config.json is hand-editable. One entry that is not an object, or has
    // no VIN, used to stop the whole platform on a TypeError from deep
    // inside the UUID generator.
    if (
      this.config.vehicles !== undefined &&
      !Array.isArray(this.config.vehicles)
    ) {
      // Before the cleanup below, which would read "not a list" as "no
      // vehicles" and delete every accessory over a typo.
      this.log.error(
        '"vehicles" in the config must be a list - fix it in the Homebridge ' +
          'UI or in config.json.',
      );
      return;
    }
    const configured = (this.config.vehicles ?? []).flatMap((entry, index) => {
      const vin =
        entry && typeof entry.vin === 'string' ? entry.vin.trim() : '';
      if (!vin) {
        this.log.warn(`Ignoring vehicle ${index + 1} in the config - no VIN`);
        return [];
      }
      return [{ vin, maxRange: entry.maxRange }];
    });

    // Take away accessories whose VIN has left the config. Done before the
    // "no vehicles" return: after it, removing the last VIN left its
    // accessory in HomeKit for good. Only when there is a list to go by,
    // though - a missing or misspelt "vehicles" key is not an instruction to
    // delete everything, rooms and automations included.
    const uuids = configured.map(({ vin }) => this.api.hap.uuid.generate(vin));
    const listed = Array.isArray(this.config.vehicles);
    for (const accessory of this.accessories) {
      if (listed && !uuids.includes(accessory.UUID)) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.log.info(
          'Removing existing accessory from cache:',
          accessory.displayName,
        );
      }
    }

    if (!configured.length) {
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
      vehicles = Array.isArray(ready) ? ready : [];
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

    let setUp = false;
    let unclearRefusals = 0;
    const attemptLogin = async (): Promise<void> => {
      // A sign-in that timed out is abandoned, not cancelled, so it can
      // still finish while a later one is under way. Whichever succeeds
      // first sets the vehicles up; nothing after that does it again.
      if (setUp) {
        return;
      }
      vehicles = [];
      // Never rejects - bluelinky catches internally - but be sure of it.
      const result: unknown = await withTimeout(
        client.login(),
        LOGIN_TIMEOUT_MS,
        'Sign-in',
      ).catch(error => error);
      if (setUp) {
        return;
      }

      // US and Europe: the login threw.
      if (result instanceof Error) {
        if (isLoginRejected(result)) {
          // Retrying cannot fix a wrong password, and repeated failed logins
          // against the account are best avoided.
          this.log.error(
            `${brand} rejected the login - check the username, password ` +
              'and region, then restart Homebridge.',
            // As text, never the error itself: it carries the sign-in
            // request, and the logger would print the password with it.
            describeError(result),
          );
          return;
        }
        // Europe's sign-in answers "no auth code" both for a wrong password
        // and when its newer sign-in service is briefly down, and nothing
        // tells them apart. Try a few times before taking it as a refusal.
        if (
          isUnclearRefusal(result) &&
          ++unclearRefusals >= MAX_UNCLEAR_REFUSALS
        ) {
          this.log.error(
            `${brand} keeps refusing the login - check the username, ` +
              'password and region, then restart Homebridge.',
            describeError(result),
          );
          return;
        }
        this.log.error('Client Error', describeError(result));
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
      setUp = true;
      const seen = new Set<string>();
      for (const { vin, maxRange } of configured) {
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
          this.log.error(`Failed to set up vehicle ${vin}`, describeError(e));
        }
      }
    };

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

    // the accessory does not yet exist, so we need to create it. Not every
    // account gives a vehicle a name, and Homebridge refuses to create an
    // accessory without one.
    const name = vehicle.nickname() || vehicle.name() || vin;
    this.log.info('Adding new accessory:', name);

    // create a new accessory
    const accessory = new this.api.platformAccessory(name, uuid);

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
  if (status !== undefined) {
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
  }
  // bluelinky's own check for a blank username or password.
  const message = (error as { message?: unknown })?.message;
  return typeof message === 'string' && /must be defined/i.test(message);
}

// bluelinky's European sign-in reports refused credentials as a plain error
// with no HTTP status, which read as a passing fault and was retried on a
// timer for good. The same errors appear when the first of its two sign-in
// routes fails for any reason, so one of them alone proves nothing.
function isUnclearRefusal(error: unknown): boolean {
  const message = (error as { message?: unknown })?.message;
  return (
    typeof message === 'string' &&
    /sign In didn't work|AuthCode was not found/i.test(message)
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

// config.json is hand-editable, and bluelinky matches region and brand
// exactly: "Kia" or "us" dies on "Constructor Kia is not managed" or "Your
// region is not supported yet". Written back, so every reader agrees.
function normaliseCredentials(config: HyundaiConfig): void {
  const credentials = config.credentials as
    | { region?: unknown; brand?: unknown }
    | undefined;
  if (!credentials || typeof credentials !== 'object') {
    return;
  }
  if (typeof credentials.region === 'string') {
    credentials.region = credentials.region.trim().toUpperCase();
  }
  credentials.brand =
    typeof credentials.brand === 'string' && credentials.brand.trim()
      ? credentials.brand.trim().toLowerCase()
      : 'hyundai';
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
