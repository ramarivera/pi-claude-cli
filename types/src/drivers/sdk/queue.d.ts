/** Single-consumer queue; ending settles every blocked reader. */
export declare class AsyncQueue<T> implements AsyncIterable<T> {
    private values;
    private readers;
    private ended;
    push(value: T): void;
    end(discard?: boolean): T[];
    discard(): T[];
    [Symbol.asyncIterator](): AsyncIterator<T>;
}
export declare function withinDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T>;
