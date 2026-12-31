import { describe, expect, it } from 'vitest';
import {
  buildConfirmationInputRequired,
  confirmationMessage,
  normalizeInputResponses,
} from '../../src/write/mrtr.js';
import { CONFIRMATION_ID } from '../../src/write/constants.js';

type ElicitWire = {
  method: string;
  params: {
    message: string;
    requestedSchema: {
      type: string;
      properties: { confirm: { type: string } };
      required: string[];
    };
  };
};

function elicitRequest(result: Record<string, unknown>): ElicitWire {
  const requests = result['inputRequests'] as Record<string, ElicitWire>;
  return requests[CONFIRMATION_ID]!;
}

describe('normalizeInputResponses — inbound MRTR answer mapping (H-1)', () => {
  it('maps a canonical accepted ElicitResult with { confirm: true } content', () => {
    const answers = normalizeInputResponses({
      [CONFIRMATION_ID]: { action: 'accept', content: { confirm: true } },
    });
    expect(answers).toEqual([{ id: CONFIRMATION_ID, value: true }]);
  });

  it('maps an accepted ElicitResult carrying { value: true } content', () => {
    const answers = normalizeInputResponses({
      [CONFIRMATION_ID]: { action: 'accept', content: { value: true } },
    });
    expect(answers).toEqual([{ id: CONFIRMATION_ID, value: true }]);
  });

  it('maps an accepted ElicitResult with no boolean content to true', () => {
    const answers = normalizeInputResponses({
      [CONFIRMATION_ID]: { action: 'accept', content: {} },
    });
    expect(answers).toEqual([{ id: CONFIRMATION_ID, value: true }]);
    const noContent = normalizeInputResponses({ [CONFIRMATION_ID]: { action: 'accept' } });
    expect(noContent).toEqual([{ id: CONFIRMATION_ID, value: true }]);
  });

  it('maps decline and cancel to false', () => {
    expect(normalizeInputResponses({ a: { action: 'decline' } })).toEqual([{ id: 'a', value: false }]);
    expect(normalizeInputResponses({ a: { action: 'cancel' } })).toEqual([{ id: 'a', value: false }]);
  });

  it('maps a plain { value: false } and bare booleans', () => {
    expect(normalizeInputResponses({ [CONFIRMATION_ID]: { value: false } }))
      .toEqual([{ id: CONFIRMATION_ID, value: false }]);
    expect(normalizeInputResponses({ [CONFIRMATION_ID]: true }))
      .toEqual([{ id: CONFIRMATION_ID, value: true }]);
    expect(normalizeInputResponses({ [CONFIRMATION_ID]: false }))
      .toEqual([{ id: CONFIRMATION_ID, value: false }]);
  });

  it('honours top-level confirm/confirmed booleans and preserves other object kinds', () => {
    expect(normalizeInputResponses({ a: { confirm: false } })).toEqual([{ id: 'a', value: false }]);
    expect(normalizeInputResponses({ a: { confirmed: true } })).toEqual([{ id: 'a', value: true }]);
    const rich = { role: 'assistant', content: { type: 'text', text: 'kept' } };
    expect(normalizeInputResponses({ a: rich })).toEqual([{ id: 'a', value: rich }]);
  });

  it('passes the internal { id, value } array shape through, normalising values', () => {
    const array = [
      { id: CONFIRMATION_ID, value: true },
      { id: 'other', value: { action: 'decline' } },
    ];
    expect(normalizeInputResponses(array)).toEqual([
      { id: CONFIRMATION_ID, value: true },
      { id: 'other', value: false },
    ]);
  });

  it('returns an empty array for null, primitives and garbage', () => {
    expect(normalizeInputResponses(null)).toEqual([]);
    expect(normalizeInputResponses(undefined)).toEqual([]);
    expect(normalizeInputResponses('true')).toEqual([]);
    expect(normalizeInputResponses(42)).toEqual([]);
    expect(normalizeInputResponses([null, 42, { noId: true }])).toEqual([]);
  });
});

describe('buildConfirmationInputRequired — canonical outbound MRTR shape', () => {
  const view: Record<string, unknown> = {
    resultType: 'input_required',
    inputRequests: [{
      id: CONFIRMATION_ID,
      type: 'confirmation',
      prompt: {
        action: 'edit_page',
        target: 'testwiki / Sandbox',
        summary: 'automated test',
        diff: '--- current\n+++ proposed\n+new body',
        warnings: ['untrusted data warning'],
      },
    }],
    requestState: '~signed-state',
    approval_state_hash: 'hash-123',
    audit_event_id: 'evt-1',
    preview: { diff: 'd', base_revision: 100 },
    diff: 'd',
    warnings: ['untrusted data warning'],
  };

  it('keys inputRequests by confirm_write with an elicitation/create boolean schema', () => {
    const result = buildConfirmationInputRequired(view);
    expect(result['resultType']).toBe('input_required');
    expect(result['requestState']).toBe('~signed-state');
    const request = elicitRequest(result);
    expect(request.method).toBe('elicitation/create');
    expect(request.params.requestedSchema.type).toBe('object');
    expect(request.params.requestedSchema.properties.confirm.type).toBe('boolean');
    expect(request.params.requestedSchema.required).toEqual(['confirm']);
  });

  it('builds a message from action/target/summary/diff/warnings', () => {
    const message = elicitRequest(buildConfirmationInputRequired(view)).params.message;
    expect(message).toContain('edit_page');
    expect(message).toContain('testwiki / Sandbox');
    expect(message).toContain('automated test');
    expect(message).toContain('+new body');
    expect(message).toContain('untrusted data warning');
  });

  it('preserves operator/audit fields verbatim and never invents them', () => {
    const result = buildConfirmationInputRequired(view);
    expect(result['approval_state_hash']).toBe('hash-123');
    expect(result['audit_event_id']).toBe('evt-1');
    expect(result['preview']).toEqual({ diff: 'd', base_revision: 100 });
    expect(result['diff']).toBe('d');
    expect(result['warnings']).toEqual(['untrusted data warning']);

    const minimal = buildConfirmationInputRequired({ requestState: 's' });
    expect(minimal['approval_state_hash']).toBeUndefined();
    expect(minimal['audit_event_id']).toBeUndefined();
    expect(minimal['preview']).toBeUndefined();
  });

  it('falls back to a generic message and still emits a valid record without a prompt', () => {
    const result = buildConfirmationInputRequired({ requestState: 's' });
    const request = elicitRequest(result);
    expect(request.method).toBe('elicitation/create');
    expect(request.params.message.length).toBeGreaterThan(0);
    expect(confirmationMessage(undefined)).toContain('Confirm');
  });
});
