/* dsh Zotero bridge bootstrap — skeleton.
 * Runtime logic (chrome handle, bridge client, Zotero API wiring) lands in Task 9.
 */

function install(data, reason) {}

async function startup({ rootURI }, reason) {
  console.log(`dsh-zotero: startup (rootURI=${rootURI}, reason=${reason})`);
}

async function shutdown({ id, version, rootURI }, reason) {}

async function uninstall(data, reason) {}
