const path = require('path');
const fs = require('fs');
const assert = require('assert/strict');
const repo = path.resolve(__dirname, '../..');
const { proto } = require(path.join(repo, 'WAProto'));
const { generateWAMessageContent, patchMessageForMdIfRequired } = require(path.join(repo, 'src/Utils/messages'));
const { shouldIncludeReportingToken } = require(path.join(repo, 'src/Utils/reporting-utils'));
const logger = require(path.join(repo, 'node_modules/pino'))({ level: 'silent' });
const image = fs.readFileSync(path.join(repo, 'Media/cat.jpeg'));
const video = fs.readFileSync(path.join(repo, 'Media/ma_gif.mp4'));
const button = { name: 'cta_copy', buttonParamsJson: '{"display_text":"Copiar","copy_code":"TESTE"}' };
const buttons = [{ buttonId: 'test', buttonText: { displayText: 'Teste' }, type: 1 }];
const options = { logger, upload: async () => ({ mediaUrl: 'https://example.invalid/test', directPath: '/test' }) };
test('interactive text + image retains media and excludes reporting', async () => {
  const m = await generateWAMessageContent({ text: 'Teste', image, jpegThumbnail: image, interactiveButtons: [button] }, options);
  assert.ok(m.interactiveMessage.header.imageMessage);
  assert.equal(m.interactiveMessage.header.hasMediaAttachment, true);
  assert.ok(!m.messageContextInfo?.messageSecret);
});
test('interactive caption + title keeps image', async () => {
  const m = await generateWAMessageContent({ caption: 'Teste', title: 'Titulo', image, jpegThumbnail: image, interactiveButtons: [button] }, options);
  assert.ok(m.interactiveMessage.header.imageMessage);
  assert.equal(m.interactiveMessage.header.title, 'Titulo');
  assert.equal(m.interactiveMessage.header.hasMediaAttachment, true);
});
for (const [type, data, header] of [['image', image, 4], ['video', video, 5], ['document', Buffer.from('teste'), 3]]) {
  test(`legacy ${type} header and wrapper`, async () => {
    const m = await generateWAMessageContent({ [type]: data, caption: 'Teste', mimetype: type === 'document' ? 'text/plain' : undefined, jpegThumbnail: image, buttons }, options);
    assert.equal(m.buttonsMessage.headerType, header);
    assert.ok(m.buttonsMessage[`${type}Message`]);
    assert.ok(patchMessageForMdIfRequired(m).documentWithCaptionMessage.message.buttonsMessage);
    assert.ok(!shouldIncludeReportingToken(m));
  });
}
test('modern interactive remains unwrapped', async () => {
  const m = { interactiveMessage: { body: { text: 'Teste' } } };
  assert.strictEqual(patchMessageForMdIfRequired(m), m);
  assert.ok(!shouldIncludeReportingToken(m));
});
for (const kind of ['buttonsMessage', 'listMessage', 'templateMessage']) test(`${kind} wrapper/reporting`, async () => {
  const m = { [kind]: {} };
  assert.ok(patchMessageForMdIfRequired(m).documentWithCaptionMessage.message[kind]);
  assert.ok(!shouldIncludeReportingToken(m));
});
test('carousel 2 cards', async () => {
  const m = await generateWAMessageContent({ text: 'Teste', cards: [{ body: 'A' }, { body: 'B' }] }, options);
  assert.equal(m.interactiveMessage.carouselMessage.cards.length, 2);
});
test('interactive context preserves quoted message and mentions', async () => {
  const m = await generateWAMessageContent({ text: 'Teste', interactiveButtons: [button], contextInfo: { stanzaId: 'quote-id' }, mentions: ['123@s.whatsapp.net'] }, options);
  assert.equal(m.interactiveMessage.contextInfo.stanzaId, 'quote-id');
  assert.deepEqual(Array.from(m.interactiveMessage.contextInfo.mentionedJid), ['123@s.whatsapp.net']);
});
test('hydrated template retains selected format through protobuf encoding', async () => {
  const templateButtons = [
    { index: 1, urlButton: { displayText: 'Abrir', url: 'https://example.com' } },
    { index: 2, callButton: { displayText: 'Ligar', phoneNumber: '+550000000000' } },
    { index: 3, quickReplyButton: { displayText: 'OK', id: 'template_ok' } }
  ];
  const m = await generateWAMessageContent({ text: 'Template teste', footer: 'Rodape', templateButtons }, options);
  const decoded = proto.Message.decode(proto.Message.encode(patchMessageForMdIfRequired(m)).finish());
  const template = decoded.documentWithCaptionMessage.message.templateMessage;
  assert.equal(template.format, 'hydratedFourRowTemplate');
  assert.equal(template.hydratedFourRowTemplate.hydratedContentText, 'Template teste');
  assert.equal(template.hydratedFourRowTemplate.hydratedFooterText, 'Rodape');
  assert.equal(template.hydratedFourRowTemplate.hydratedButtons.length, 3);
  assert.equal(template.hydratedFourRowTemplate.hydratedButtons[2].quickReplyButton.id, 'template_ok');
  assert.equal(template.fourRowTemplate, null);
});
test('normal text keeps reporting eligibility', async () => assert.ok(shouldIncludeReportingToken({ conversation: 'Teste' })));
