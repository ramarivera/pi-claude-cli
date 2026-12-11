/** One subscriber owns each provider round; the driver pump never stops with it. */
export declare class Channel<T> implements AsyncIterable<T> {
    private readonly values;
    private wake?;
    private ended;
    push(value: T): void;
    end(): void;
    [Symbol.asyncIterator](): AsyncGenerator<T>;
}
