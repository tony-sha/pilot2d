import { Pilot2DError } from '../security/safe-io.mjs';
import { godot4Driver } from './godot4.mjs';

const DRIVERS = new Map();

export function registerDriver(name, driver) {
  if (!name || typeof name !== 'string' || !driver || typeof driver.verify !== 'function') {
    throw new Pilot2DError('Invalid driver registration', 2, 'INVALID_DRIVER');
  }
  DRIVERS.set(name, driver);
}

export function getDriver(name = 'godot4') {
  const driver = DRIVERS.get(name);
  if (!driver) {
    throw new Pilot2DError(
      `Unknown driver "${name}". Available drivers: ${listDrivers().join(', ')}`,
      2,
      'UNKNOWN_DRIVER',
    );
  }
  return driver;
}

export function listDrivers() {
  return [...DRIVERS.keys()].sort();
}

registerDriver('godot4', godot4Driver);
