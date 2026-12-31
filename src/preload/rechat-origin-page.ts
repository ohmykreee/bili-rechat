/**
 * Runs in the page's main world. The proxy page uses its own origin both for
 * relative requests and when rechat builds the overlay URL. Keep requests on
 * the proxy, but make URLs explicitly built from window.location.origin point
 * at the real rechat origin.
 *
 * This function is passed to contextBridge.executeInMainWorld, so it must not
 * reference any module-scoped values.
 */
export function installRechatOriginUrlShim(rechatOrigin: string): void {
  const scope = globalThis as typeof globalThis & {
    URL: typeof URL;
    location?: Location;
  };
  const pageOrigin = scope.location?.origin;
  if (!pageOrigin || pageOrigin === rechatOrigin) return;

  const NativeURL = scope.URL;
  const installed = Symbol.for("bili-rechat.rechat-origin-url-shim");
  if (Reflect.get(scope, installed) === true) return;

  const rewriteArguments = (args: unknown[]): unknown[] => {
    if (args.length < 2 || args[1] !== pageOrigin) return args;
    const next = [...args];
    next[1] = rechatOrigin;
    return next;
  };

  const ShimURL = new Proxy(NativeURL, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, rewriteArguments(args), newTarget);
    },
  });
  Object.defineProperty(scope, installed, {
    value: true,
    configurable: true,
  });
  Object.defineProperty(scope, "URL", {
    value: ShimURL,
    configurable: true,
    writable: true,
  });
}
