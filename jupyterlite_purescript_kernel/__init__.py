"""PureScript kernel for JupyterLite (a prebuilt JupyterLite/JupyterLab extension).

Installing this package is enough: `jupyter lite build` picks the extension up from
share/jupyter/labextensions.
"""
from ._version import __version__

__all__ = ["__version__"]


def _jupyter_labextension_paths():
    return [{"src": "labextension", "dest": "jupyterlite-purescript-kernel"}]
