const kernel = () => globalThis.__purescriptKernel;

// a Python object as JavaScript value: a deep copy (list -> Array, dict -> Object, numpy array ->
// typed array); numbers, strings, booleans and None arrive converted already
const toJs = value => {
  if (value === null || typeof value !== "object" || typeof value.toJs !== "function") return value;
  try {
    return value.toJs();
  } finally {
    value.destroy();
  }
};

const fromPromise = promise => (onError, onSuccess) => {
  promise().then(onSuccess, onError);
  return (cancelError, onCancelerError, onCancelerSuccess) => onCancelerSuccess();
};

export const _python = fromPromise(() => kernel().python());

export const _install = py => packages => fromPromise(() => py.installPackages(packages));

export const exec = py => code => () => {
  toJs(py.runPython(code));
};

export const evalImpl = py => code => () => toJs(py.runPython(code));

export const get = py => name => () => toJs(py.globals.get(name));

export const set = py => name => value => () => {
  const isData = value !== null && typeof value === "object" && !ArrayBuffer.isView(value);
  const converted = isData ? py.toPy(value) : value;
  py.globals.set(name, converted);
  if (isData && typeof converted?.destroy === "function") converted.destroy();
};

export const typedToArray = value => (ArrayBuffer.isView(value) && !(value instanceof DataView) ? Array.from(value) : value);

export const emptyRecord = () => ({});
