export const element = () => {
  const el = globalThis.__purescriptKernel?.output();
  if (!el) {
    throw new Error('Kernel.Output.element: no cell is running (call it when the cell starts, ' +
      'before the first asynchronous step)');
  }
  return el;
};
