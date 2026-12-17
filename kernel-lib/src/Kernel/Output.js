const kernel = (what) => {
  const k = globalThis.__purescriptKernel;
  if (!k?.running()) {
    throw new Error(`Kernel.Output.${what}: no cell is running (call it when the cell starts, ` +
      'before the first asynchronous step)');
  }
  return k;
};

export const element = () => kernel('element').output();

export const onCleanup = action => () => {
  kernel('onCleanup').onCleanup(action);
};
