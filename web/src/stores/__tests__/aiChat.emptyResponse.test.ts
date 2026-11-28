import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../api/agentChat';
import type { AIProvidersState } from '../../api/aiChat';

const { mockGet, mockDelete, mockGetSessionId, mockFetch } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockDelete: vi.fn(),
  mockGetSessionId: vi.fn(() => 'sess-empty'),
  mockFetch: vi.fn(),
}));

vi.mock('../../api/client', () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
    defaults: { baseURL: '/api/v1' },
  },
  getSessionId: () => mockGetSessionId(),
}));

import { useAIChat } from '../aiChat';

const EMPTY_RESPONSE_NOTICE = {
  severity: 'warning',
  key: 'aiChat.notice.empty_response',
};

const DONE_STOP: AgentEvent = {
  type: 'done',
  finish_reason: 'stop',
  usage: null,
  cached: false,
};

/**
 * `length` is not in AgentFinishReason and the contract does not widen it:
 * the store treats it like `stop`, so this event is built with a cast.
 */
const DONE_LENGTH = {
  type: 'done',
  finish_reason: 'length',
  usage: null,
  cached: false,
} as unknown as AgentEvent;

const TOOL_CALL: AgentEvent = {
  type: 'tool_call',
  invocation_id: 'inv_empty_1',
  name: 'get_profile',
  args: { section: 'S-37' },
  requires_confirmation: false,
};

const TOOL_RESULT: AgentEvent = {
  type: 'tool_result',
  invocation_id: 'inv_empty_1',
  name: 'get_profile',
  ok: true,
  summary: 'listo',
  duration_ms: 3,
  error: null,
};

const PENDING_CONFIRMATION = {
  invocationId: 'inv_empty_2',
  name: 'generate_sections_manual',
  argsSummary: 'Reemplaza 2 secciones',
};

function providersBody(overrides: Partial<AIProvidersState> = {}): AIProvidersState {
  return {
    providers: ['ollama', 'lmstudio', 'openai'],
    supports_tool_calls: { ollama: false, lmstudio: true, openai: true },
    chat_enabled: true,
    chat_provider: 'lmstudio',
    chat_local_only: true,
    chat_model: 'qwen3-32b',
    ...overrides,
  };
}

function ndjsonResponse(lines: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

beforeEach(() => {
  window.localStorage.clear();
  mockGet.mockReset();
  mockDelete.mockReset();
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
  mockGetSessionId.mockReturnValue('sess-empty');
  useAIChat.getState().reset();
});

describe('aiChat store — aviso de turno sin respuesta (contrato C7)', () => {
  it('done/stop after a turn with no output shows the empty_response warning', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('a text event with content before done/stop suppresses the warning', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent({ type: 'text', content: 'hola' });
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().notice).toBeNull();
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('an empty text event does not count as output', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent({ type: 'text', content: '' });
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
  });

  it('a whitespace-only text event is not output and creates no bubble', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent({ type: 'text', content: '   \n\t  ' });
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
    expect(useAIChat.getState().messages.filter((m) => m.kind === 'agent')).toEqual([]);
  });

  it('done/length without text shows the warning like done/stop', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent(DONE_LENGTH);
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('a tool_call and its tool_result before done/stop do not count: the warning shows', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent(TOOL_CALL);
    useAIChat.getState().applyAgentEvent(TOOL_RESULT);
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it.each([
    [
      'confirmation_required',
      {
        type: 'confirmation_required',
        invocation_id: 'inv_empty_2',
        name: 'generate_sections_manual',
        args_summary: 'Reemplaza 2 secciones',
      } as AgentEvent,
    ],
    [
      'error',
      { type: 'error', content: 'proveedor caído' } as AgentEvent,
    ],
  ])('a %s event before done/stop suppresses the warning', (_name, event) => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent(event);
    useAIChat.getState().applyAgentEvent({
      type: 'done',
      finish_reason: 'stop',
      usage: null,
      cached: false,
    });
    expect(useAIChat.getState().notice?.key).not.toBe('aiChat.notice.empty_response');
  });

  it('a tool_call, a tool_result and text with content before done/stop show no warning', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent(TOOL_CALL);
    useAIChat.getState().applyAgentEvent(TOOL_RESULT);
    useAIChat.getState().applyAgentEvent({ type: 'text', content: 'Listo.' });
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().notice).toBeNull();
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('paragraph breaks between text events stay in one bubble', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent({ type: 'text', content: 'Hola' });
    useAIChat.getState().applyAgentEvent({ type: 'text', content: '\n\n' });
    useAIChat.getState().applyAgentEvent({ type: 'text', content: 'mundo' });
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().messages.filter((m) => m.kind === 'agent')).toEqual([
      expect.objectContaining({ text: 'Hola\n\nmundo' }),
    ]);
    expect(useAIChat.getState().notice).toBeNull();
  });

  it('done/confirmation_required never shows the warning', () => {
    useAIChat.setState({ turnAwaitingOutput: true });
    useAIChat.getState().applyAgentEvent({
      type: 'done',
      finish_reason: 'confirmation_required',
      usage: null,
      cached: false,
    });
    expect(useAIChat.getState().notice).toBeNull();
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('done/stop without a started turn (initial state) shows no warning', () => {
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
    useAIChat.getState().applyAgentEvent(DONE_STOP);
    expect(useAIChat.getState().notice).toBeNull();
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('reset clears the flags', () => {
    useAIChat.setState({ turnAwaitingOutput: true, turnToolResultIsOutput: true });
    useAIChat.getState().reset();
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
    expect(useAIChat.getState().turnToolResultIsOutput).toBe(false);
  });
});

describe('aiChat store — aviso de turno sin respuesta en send()', () => {
  beforeEach(() => {
    mockGet.mockResolvedValue({ data: providersBody() });
    return useAIChat.getState().loadProviderState();
  });

  it('a turn whose stream is only done/stop shows the empty_response warning', async () => {
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse(['{"type":"done","finish_reason":"stop","usage":null,"cached":false}']),
    );
    await useAIChat.getState().send('hola');
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
    expect(useAIChat.getState().messages.map((m) => m.kind)).toEqual(['user']);
  });

  it('the flag is re-armed per turn: an empty second turn warns after a replied first turn', async () => {
    mockFetch
      .mockResolvedValueOnce(
        ndjsonResponse([
          '{"type":"text","content":"Hola"}',
          '{"type":"done","finish_reason":"stop","usage":null,"cached":false}',
        ]),
      )
      .mockResolvedValueOnce(
        ndjsonResponse(['{"type":"done","finish_reason":"stop","usage":null,"cached":false}']),
      );
    await useAIChat.getState().send('primera');
    expect(useAIChat.getState().notice).toBeNull();
    await useAIChat.getState().send('segunda');
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
  });

  it('a stream that only delivers tool_call and tool_result and closes without done shows the warning', async () => {
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse([JSON.stringify(TOOL_CALL), JSON.stringify(TOOL_RESULT)]),
    );
    await useAIChat.getState().send('hola');
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('a stream with zero events that closes shows the warning', async () => {
    mockFetch.mockResolvedValueOnce(ndjsonResponse([]));
    await useAIChat.getState().send('hola');
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('send re-arms the turn: a leftover turnToolResultIsOutput does not count', async () => {
    useAIChat.setState({ turnToolResultIsOutput: true });
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse([
        JSON.stringify(TOOL_RESULT),
        '{"type":"done","finish_reason":"stop","usage":null,"cached":false}',
      ]),
    );
    await useAIChat.getState().send('hola');
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
  });

  it('an error event followed by the stream closing keeps the provider error notice', async () => {
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse(['{"type":"error","content":"proveedor caído"}']),
    );
    await useAIChat.getState().send('hola');
    expect(useAIChat.getState().notice).toEqual({
      severity: 'error',
      key: 'aiChat.notice.provider_unreachable',
    });
  });

  it('a turn the user aborts while streaming does not show the warning', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify(TOOL_CALL)}\n`));
      },
    });
    mockFetch.mockResolvedValueOnce(
      new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson' },
      }),
    );
    const turn = useAIChat.getState().send('hola');
    await vi.waitFor(() => {
      expect(useAIChat.getState().messages.some((m) => m.kind === 'tool')).toBe(true);
    });
    useAIChat.getState().abort();
    await expect(turn).resolves.toBe(false);
    expect(useAIChat.getState().notice).toBeNull();
  });
});

describe('aiChat store — aviso de turno sin respuesta en confirmaciones', () => {
  beforeEach(() => {
    useAIChat.setState({ pendingConfirmation: PENDING_CONFIRMATION });
  });

  it('an approved confirmation whose stream is tool_result + done/stop shows no warning', async () => {
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse([
        JSON.stringify({ ...TOOL_RESULT, invocation_id: 'inv_empty_2', name: 'generate_sections_manual' }),
        '{"type":"done","finish_reason":"stop","usage":null,"cached":false}',
      ]),
    );
    await useAIChat.getState().approve();
    expect(useAIChat.getState().notice).toBeNull();
    expect(useAIChat.getState().turnAwaitingOutput).toBe(false);
  });

  it('an approved confirmation whose stream is only done/stop shows the warning', async () => {
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse(['{"type":"done","finish_reason":"stop","usage":null,"cached":false}']),
    );
    await useAIChat.getState().approve();
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
  });

  it('a rejected confirmation whose stream is only done/stop shows the warning', async () => {
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse(['{"type":"done","finish_reason":"stop","usage":null,"cached":false}']),
    );
    await useAIChat.getState().deny();
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
  });

  it('a rejected confirmation whose stream has a tool_result + done/stop still shows the warning', async () => {
    mockFetch.mockResolvedValueOnce(
      ndjsonResponse([
        JSON.stringify({ ...TOOL_RESULT, invocation_id: 'inv_empty_2', name: 'generate_sections_manual' }),
        '{"type":"done","finish_reason":"stop","usage":null,"cached":false}',
      ]),
    );
    await useAIChat.getState().deny();
    expect(useAIChat.getState().notice).toEqual(EMPTY_RESPONSE_NOTICE);
  });
});
