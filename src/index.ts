import type { JupyterFrontEnd, JupyterFrontEndPlugin } from '@jupyterlab/application';
import { PageConfig, URLExt } from '@jupyterlab/coreutils';
import { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import { IKernelSpecs } from '@jupyterlite/services';

import { PureScriptKernel, type IFileAccess } from './kernel';
import { rendererFactory } from './runner';
import { reactiveFrontendPlugin } from './reactive/frontend';
import { reactiveKernelPlugin } from './reactive/kernel';

const PACKAGE = 'jupyterlite-purescript-kernel';

// a plain "λ" badge (no third-party artwork)
const LOGO = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="10" fill="#1d222d"/>' +
  '<text x="32" y="45" font-size="40" text-anchor="middle" fill="#fff" font-family="sans-serif">λ</text></svg>'
);

/** The extension's static assets, as served by JupyterLite. */
function assetsUrl(): string {
  const extensions = PageConfig.getOption('fullLabextensionsUrl');
  return new URL(URLExt.join(extensions, PACKAGE, 'static', 'purs') + '/', location.href).href;
}

const kernel: JupyterFrontEndPlugin<void> = {
  id: `${PACKAGE}:kernel`,
  autoStart: true,
  requires: [IKernelSpecs],
  activate: (app: JupyterFrontEnd, kernelspecs: IKernelSpecs) => {
    // %load reads modules from the notebook's files (JupyterLite contents)
    const contents = app.serviceManager.contents;
    const files: IFileAccess = {
      read: async path => {
        try {
          const model = await contents.get(path, { content: true, format: 'text', type: 'file' });
          return typeof model.content === 'string' ? model.content : undefined;
        } catch {
          return undefined;
        }
      },
      stat: async path => {
        try {
          const model = await contents.get(path, { content: true });
          if (model.type === 'directory') {
            return { type: 'directory', entries: (model.content as { path: string }[]).map(e => e.path) };
          }
          return { type: 'file', entries: [] };
        } catch {
          return undefined;
        }
      }
    };
    kernelspecs.register({
      spec: {
        name: 'purescript',
        display_name: 'PureScript',
        language: 'purescript',
        argv: [],
        resources: { 'logo-32x32': LOGO, 'logo-64x64': LOGO }
      },
      create: async options => new PureScriptKernel({
        ...options,
        assetsUrl: assetsUrl(),
        // inert until %reactive on (or a reactive notebook) connects through the frontend plugin
        plugins: [reactiveKernelPlugin],
        files
      })
    });
  }
};

const renderer: JupyterFrontEndPlugin<void> = {
  id: `${PACKAGE}:renderer`,
  autoStart: true,
  requires: [IRenderMimeRegistry],
  activate: (_app: JupyterFrontEnd, rendermime: IRenderMimeRegistry) => {
    rendermime.addFactory(rendererFactory, rendererFactory.defaultRank);
  }
};

// reactive notebooks; a site can leave them out with
// disabledExtensions: ["jupyterlite-purescript-kernel:reactive"]
const reactive = reactiveFrontendPlugin(`${PACKAGE}:reactive`);

export default [kernel, renderer, reactive];
