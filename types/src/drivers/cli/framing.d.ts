/** Bounded UTF-8 NDJSON framing shared by subprocess stdout and private IPC. */
export declare class JsonLines {
    private readonly receive;
    private readonly maxBytes;
    private decoder;
    private remainder;
    constructor(receive: (value: unknown) => void, maxBytes?: number);
    push(chunk: Buffer): void;
    end(): void;
    private drain;
    private parse;
}
export declare class EventQueue<T> implements AsyncIterable<T> {
    private items;
    private waiter;
    private ended;
    push(value: T): void;
    end(): void;
    [Symbol.asyncIterator](): AsyncIterator<T>;
}
