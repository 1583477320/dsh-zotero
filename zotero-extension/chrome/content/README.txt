dsh-zotero chrome content placeholder
=====================================

This file exists only so the chrome/content/ directory is present in the XPI:
a ZIP cannot store an empty directory, and bootstrap.js registers a content
package named "dsh-zotero" pointing here.

The extension currently ships no chrome documents; all runtime code is loaded
as subscripts from src/ by bootstrap.js.
