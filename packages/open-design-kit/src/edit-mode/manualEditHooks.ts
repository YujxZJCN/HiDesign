export interface ManualEditInjectorHooks {
  buildManualEditKeyboardGuard: () => string;
  buildManualEditBridgeStyle: () => string;
  buildManualEditBridge: (enabled: boolean, parentOrigin?: string) => string;
}

let registeredHooks: ManualEditInjectorHooks | undefined;

export function registerManualEditInjectorHooks(hooks: ManualEditInjectorHooks): void {
  registeredHooks = hooks;
}

export function getManualEditInjectorHooks(): ManualEditInjectorHooks | undefined {
  return registeredHooks;
}
