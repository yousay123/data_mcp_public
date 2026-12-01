// Optional cross-repository contract check. Takes a built host checkout, uses
// real snapshot/envelope/custody/assembly code and only temp files/fake uploads.
import assert from 'node:assert/strict';
import { constants, closeSync, existsSync, mkdtempSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { snapshotNativeOutputs } from '../src/result-agent/native-snapshot.js';
import { prepareHostResultDelivery } from '../src/mcp/host-result-delivery.js';

if (process.argv.length !== 3) throw new Error('usage: node test-host-image-handoff.mjs <built-host-checkout>');
const host = resolve(process.argv[2]);
const load = module => import(pathToFileURL(join(host, 'dist', module)).href);
const { parseTrustedResultDelivery, consumeTrustedResultDeliverySources } = await load('core/plugins/mcp/trusted-result-delivery.js');
const { PluginResultArtifactStore } = await load('core/plugins/mcp/result-artifact-store.js');
const { ProtectedResultStore } = await load('services/protected-result-store.js');
const { deliverProtectedResult } = await load('services/protected-result-delivery.js');
const { buildCanonicalFinalReplyCard } = await load('im/lark/md-card.js');
const root = mkdtempSync(join(tmpdir(), 'host-image-handoff-'));
const output = join(root, 'output'), outboundPath = join(root, 'outbound');
mkdirSync(output); mkdirSync(outboundPath);
const outputFd = openSync(output, constants.O_RDONLY | constants.O_DIRECTORY);
const outboundFd = openSync(outboundPath, constants.O_RDONLY | constants.O_DIRECTORY);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
try {
  writeFileSync(join(output, '预览 one.png'), png);
  writeFileSync(join(output, 'spare.png'), png);
  writeFileSync(join(output, 'note.txt'), 'inert fixture');
  const snapshots = snapshotNativeOutputs({ outputFd, outboundFd, outboundPath, taskId: randomUUID(),
    deadlineMs: Date.now() + 10_000, fileNames: ['预览 one.png', 'spare.png', 'note.txt'] });
  const files = snapshots.map(file => ({ path: join(outboundPath, file.target), filename: file.name }));
  assert(files.every(file => !file.path.endsWith('/' + file.filename)), 'snapshot paths must differ from logical names');
  const caller = { source: 'gateway_meta', senderType: 'user', requestLarkAppId: 'cli_fixture',
    requestUserUnionId: 'on_fixture', turnId: 'om_fixture', hostCapabilities: ['result_delivery_receipt_only_v1'] };
  const envelope = prepareHostResultDelivery(caller, { deliveryId: `data-result-${randomUUID()}`,
    markdown: 'BEFORE\n\n![preview](outputs/预览%20one.png)\n\nAFTER', files }, root);
  assert(!JSON.stringify(envelope.content).includes('outputs/'), 'model-facing receipt stays metadata-only');
  const delivery = parseTrustedResultDelivery(envelope._meta.botmuxHostDelivery, root);
  assert.deepEqual(delivery.files.map(file => file.name), ['预览 one.png', 'spare.png', 'note.txt']);
  assert.deepEqual(delivery.files[0].data, png);
  const dataDir = join(root, 'data');
  const artifacts = new PluginResultArtifactStore({ dataDir });
  const artifact = artifacts.create({ pluginId: 'reference-reporter', delivery, ownerUnionId: 'on_fixture',
    larkAppId: 'cli_fixture', sessionId: 'session_fixture', turnId: 'om_fixture' });
  consumeTrustedResultDeliverySources(delivery);
  assert(files.every(file => !existsSync(file.path)), 'source cleanup must still consume physical paths');
  const manifest = artifacts.redeem(artifact.viewToken, 'on_fixture');
  const context = { appId: 'cli_fixture', pluginId: 'reference-reporter', sessionId: 'session_fixture',
    turnId: 'om_fixture', ownerUnionId: 'on_fixture', chatId: 'oc_fixture' };
  const store = new ProtectedResultStore(dataDir);
  let imageCount = 0, fileCount = 0, card = '';
  const receipt = await deliverProtectedResult({ store, context, deliveryId: delivery.deliveryId,
    markdown: artifacts.readSummary(manifest), files: manifest.files.map((_, index) => artifacts.readFile(manifest, index)),
    assertAuthority() {},
    async upload(name, data) { assert.equal(name, 'note.txt'); assert.equal(data.toString(), 'inert fixture'); fileCount++; return 'file_fixture'; },
    async uploadImage(data) { assert.deepEqual(data, png); return ['img_v3_inline_fixture', 'img_v3_trailing_fixture'][imageCount++]; },
    async send(content, type) { if (type === 'interactive') { card = content; return 'om_primary'; } return 'om_attachment'; },
    render: (markdown, imageKeys) => buildCanonicalFinalReplyCard({ markdown, imageKeys, localHomeLinkMode: 'disabled' }),
  });
  const sequence = ['BEFORE', 'img_v3_inline_fixture', 'AFTER', 'img_v3_trailing_fixture'].map(marker => card.indexOf(marker));
  assert(sequence.every(index => index >= 0));
  assert(sequence.every((index, i) => i === 0 || index > sequence[i - 1]));
  assert(!card.includes('outputs/'));
  assert(!card.includes('[Image omitted]'));
  assert.deepEqual(receipt.messageIds, ['om_primary', 'om_attachment']);
  assert.equal(store.status(context, delivery.deliveryId).status, 'delivered');
  assert.equal(imageCount, 2); assert.equal(fileCount, 1);
  console.log(JSON.stringify({ status: 'passed', snapshotFiles: snapshots.length, referencedImages: 1,
    trailingImages: 1, fileAttachments: fileCount, originalPositionPreserved: true,
    physicalPathCustodyAndCleanup: true, receiptOnly: true, realModelOrNetworkCalls: 0 }));
} finally {
  closeSync(outputFd); closeSync(outboundFd); rmSync(root, { recursive: true, force: true });
}
