import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';

export type EslHeaders = Readonly<Record<string, string>>;
export type EslEvent = {
  headers: EslHeaders;
  body: string;
};

type PendingCommand = {
  resolve: (frame: EslEvent) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export class EslClient extends EventEmitter {
  private socket: Socket | null = null;
  private buffer = Buffer.alloc(0);
  private readonly pending: PendingCommand[] = [];
  private connecting: Promise<void> | null = null;
  private authenticated = false;
  private readonly unsolicitedFrames: EslEvent[] = [];
  private readonly completedJobs = new Map<string, string>();

  public constructor(
    private readonly options: {
      host: string;
      port: number;
      password: string;
      connectTimeoutMs: number;
    },
  ) {
    super();
  }

  public get connected(): boolean {
    return this.authenticated && this.socket !== null && !this.socket.destroyed;
  }

  public connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    this.connecting ??= this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  public async disconnect(): Promise<void> {
    this.authenticated = false;
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        socket.end();
      });
    }
    this.rejectPending(new Error('ESL disconnected'));
  }

  public async api(command: string, timeoutMs = 10_000): Promise<string> {
    assertCommand(command);
    const frame = await this.sendCommand(`api ${command}\n\n`, timeoutMs);
    return frame.body || frame.headers['reply-text'] || '';
  }

  public async bgApi(command: string, timeoutMs = 120_000): Promise<string> {
    assertCommand(command);
    const accepted = await this.sendCommand(`bgapi ${command}\n\n`, 10_000);
    const reply = accepted.headers['reply-text'] ?? accepted.body;
    const jobId = /Job-UUID:\s*([A-Fa-f0-9-]+)/.exec(reply)?.[1] ?? accepted.headers['job-uuid'];
    if (!jobId) throw new Error(`FreeSWITCH did not return a background job UUID: ${reply}`);
    const alreadyCompleted = this.completedJobs.get(jobId);
    if (alreadyCompleted !== undefined) {
      this.completedJobs.delete(jobId);
      return alreadyCompleted;
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('event', listener);
        reject(new Error(`FreeSWITCH background job ${jobId} timed out`));
      }, timeoutMs);
      const listener = (event: EslEvent): void => {
        if (
          event.headers['event-name'] === 'BACKGROUND_JOB' &&
          event.headers['job-uuid'] === jobId
        ) {
          clearTimeout(timer);
          this.off('event', listener);
          this.completedJobs.delete(jobId);
          resolve(event.body);
        }
      };
      this.on('event', listener);
    });
  }

  private async doConnect(): Promise<void> {
    const socket = new Socket();
    socket.setKeepAlive(true, 15_000);
    socket.setNoDelay(true);
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error) => this.emit('error', error));
    socket.on('close', () => {
      this.authenticated = false;
      this.rejectPending(new Error('ESL socket closed'));
      this.emit('disconnect');
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('ESL connection timed out')),
        this.options.connectTimeoutMs,
      );
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.connect(this.options.port, this.options.host, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const authRequest = await this.waitForUnsolicited(this.options.connectTimeoutMs);
    if (authRequest.headers['content-type'] !== 'auth/request') {
      throw new Error(`Unexpected ESL greeting: ${authRequest.headers['content-type'] ?? 'none'}`);
    }
    const auth = await this.sendCommand(
      `auth ${this.options.password}\n\n`,
      this.options.connectTimeoutMs,
    );
    const authReply = auth.headers['reply-text'] ?? auth.body;
    if (!authReply.startsWith('+OK')) throw new Error(`ESL authentication failed: ${authReply}`);
    this.authenticated = true;
    const subscription = await this.sendCommand(
      'event plain CHANNEL_CREATE CHANNEL_EXECUTE CHANNEL_EXECUTE_COMPLETE CHANNEL_PARK CHANNEL_PROGRESS CHANNEL_PROGRESS_MEDIA CHANNEL_ANSWER CHANNEL_HANGUP_COMPLETE BACKGROUND_JOB CUSTOM sofia::notify_watched_header\n\n',
      this.options.connectTimeoutMs,
    );
    const subscriptionReply = subscription.headers['reply-text'] ?? subscription.body;
    if (!subscriptionReply.startsWith('+OK'))
      throw new Error(`ESL event subscription failed: ${subscriptionReply}`);
    this.emit('connect');
  }

  private waitForUnsolicited(timeoutMs: number): Promise<EslEvent> {
    const queued = this.unsolicitedFrames.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('frame', listener);
        reject(new Error('Timed out waiting for ESL greeting'));
      }, timeoutMs);
      const listener = (frame: EslEvent): void => {
        clearTimeout(timer);
        this.off('frame', listener);
        resolve(frame);
      };
      this.on('frame', listener);
    });
  }

  private sendCommand(command: string, timeoutMs: number): Promise<EslEvent> {
    if (!this.socket || this.socket.destroyed)
      return Promise.reject(new Error('ESL is not connected'));
    return new Promise<EslEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.pending.findIndex((item) => item.resolve === resolve);
        if (index >= 0) this.pending.splice(index, 1);
        reject(new Error('ESL command timed out'));
      }, timeoutMs);
      this.pending.push({ resolve, reject, timer });
      this.socket!.write(command, 'utf8');
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\n\n');
      if (headerEnd < 0) return;
      const headerBlock = this.buffer.subarray(0, headerEnd).toString('utf8').replaceAll('\r', '');
      const headers = parseHeaders(headerBlock);
      const contentLength = Number(headers['content-length'] ?? '0');
      if (
        !Number.isSafeInteger(contentLength) ||
        contentLength < 0 ||
        contentLength > 4 * 1024 * 1024
      ) {
        this.socket?.destroy(new Error('Invalid ESL content length'));
        return;
      }
      const frameLength = headerEnd + 2 + contentLength;
      if (this.buffer.length < frameLength) return;
      const body = this.buffer.subarray(headerEnd + 2, frameLength).toString('utf8');
      this.buffer = this.buffer.subarray(frameLength);
      this.dispatchFrame({ headers, body });
    }
  }

  private dispatchFrame(frame: EslEvent): void {
    const contentType = frame.headers['content-type'];
    if (contentType === 'text/event-plain') {
      const eventHeaderEnd = frame.body.indexOf('\n\n');
      const headerText = eventHeaderEnd >= 0 ? frame.body.slice(0, eventHeaderEnd) : frame.body;
      const body = eventHeaderEnd >= 0 ? frame.body.slice(eventHeaderEnd + 2) : '';
      const event = { headers: parseHeaders(headerText), body } satisfies EslEvent;
      if (event.headers['event-name'] === 'BACKGROUND_JOB' && event.headers['job-uuid']) {
        this.completedJobs.set(event.headers['job-uuid'], event.body);
        const expiry = setTimeout(
          () => this.completedJobs.delete(event.headers['job-uuid']!),
          120_000,
        );
        expiry.unref();
      }
      this.emit('event', event);
      return;
    }
    const pending = this.pending.shift();
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(frame);
    } else {
      if (this.listenerCount('frame') > 0) this.emit('frame', frame);
      else this.unsolicitedFrames.push(frame);
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.splice(0)) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

function parseHeaders(block: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of block.split('\n')) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const raw = line.slice(separator + 1).trim();
    try {
      result[key] = decodeURIComponent(raw);
    } catch {
      result[key] = raw;
    }
  }
  return result;
}

function assertCommand(command: string): void {
  if (command.length === 0 || command.length > 4096 || /[\r\n\0]/.test(command)) {
    throw new Error('Unsafe ESL command');
  }
}
