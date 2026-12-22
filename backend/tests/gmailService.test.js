'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const gmailService = require('../services/gmailService');
const DecisionEvent = require('../models/DecisionEvent');

test('gmailService.listHistory reads every page returned by history.list and filters sent/non-inbox messages', async () => {
  const calls = [];

  const fakeGmail = {
    users: {
      history: {
        async list(params) {
          calls.push(params);
          if (!params.pageToken) {
            return {
              data: {
                history: [
                  {
                    id: '201',
                    messagesAdded: [
                      { message: { id: 'm1', labelIds: ['INBOX'] } },
                      { message: { id: 'sent', labelIds: ['SENT'] } },
                    ],
                  },
                ],
                nextPageToken: 'page-2',
              },
            };
          }
          assert.equal(params.pageToken, 'page-2');
          return {
            data: {
              history: [
                {
                  id: '202',
                  messagesAdded: [
                    { message: { id: 'm2', labelIds: ['INBOX', 'UNREAD'] } },
                    { message: { id: 'label-only', labelIds: ['STARRED'] } },
                  ],
                },
              ],
            },
          };
        },
      },
    },
  };

  const records = await gmailService.listHistory('tenant-1', '200', { gmail: fakeGmail });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].startHistoryId, '200');
  assert.equal(calls[1].pageToken, 'page-2');
  assert.deepEqual(records, [
    { historyId: '201', messages: [{ messageId: 'm1', threadId: undefined, labelIds: ['INBOX'] }] },
    {
      historyId: '202',
      messages: [{ messageId: 'm2', threadId: undefined, labelIds: ['INBOX', 'UNREAD'] }],
    },
  ]);
});

test('gmailService.listNewMessageIds keeps working across all history pages', async () => {
  const fakeGmail = {
    users: {
      history: {
        async list(params) {
          if (!params.pageToken) {
            return {
              data: {
                history: [
                  { id: '1', messagesAdded: [{ message: { id: 'a', labelIds: ['INBOX'] } }] },
                ],
                nextPageToken: 'next',
              },
            };
          }
          return {
            data: {
              history: [
                { id: '2', messagesAdded: [{ message: { id: 'b', labelIds: ['INBOX'] } }] },
              ],
            },
          };
        },
      },
    },
  };

  const ids = await gmailService.listNewMessageIds('tenant-1', '0', { gmail: fakeGmail });
  assert.deepEqual(ids, ['a', 'b']);
});

test('gmailService.listRecentInboxMessageIds lists deduped recent inbox messages', async () => {
  let captured;
  const fakeGmail = {
    users: {
      messages: {
        async list(params) {
          captured = params;
          return {
            data: {
              messages: [{ id: 'a' }, { id: 'b' }, { id: 'a' }],
            },
          };
        },
      },
    },
  };

  const ids = await gmailService.listRecentInboxMessageIds('tenant-1', {
    gmail: fakeGmail,
    maxMessages: 2,
  });

  assert.deepEqual(captured, {
    userId: 'me',
    labelIds: ['INBOX'],
    maxResults: 2,
  });
  assert.deepEqual(ids, ['a', 'b']);
});

test('DecisionEvent schema has the unique tenant + gmailMessageId index', () => {
  const indexes = DecisionEvent.schema.indexes();
  const index = indexes.find(
    ([fields]) =>
      fields.userId === 1 && fields['content.gmailMessageId'] === 1
  );

  assert.ok(index, 'expected a compound index on userId + content.gmailMessageId');
  const [, options] = index;
  assert.equal(options.unique, true);
  assert.ok(options.partialFilterExpression || options.sparse);
});
