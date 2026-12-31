/**
 * Ends one of Forge's Vite watch processes when Forge is gone. Forge stops them
 * on a normal exit, but they outlive it when it is killed. Does nothing in other
 * processes that load the Vite configs.
 */
export function exitWithForge() {
  if (process.env.FORGE_VITE_WATCH !== '1') return;
  if (process.connected === false) process.exit();
  process.once('disconnect', () => process.exit());
}
