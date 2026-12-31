import { contextBridge } from "electron";
import { readRechatOriginArgument } from "../shared/rechat-origin";
import { installRechatOriginUrlShim } from "./rechat-origin-page";

const rechatOrigin = readRechatOriginArgument(process.argv);
if (rechatOrigin) {
  contextBridge.executeInMainWorld({
    func: installRechatOriginUrlShim,
    args: [rechatOrigin],
  });
}
