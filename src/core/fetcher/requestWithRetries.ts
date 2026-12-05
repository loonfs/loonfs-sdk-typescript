const INITIAL_RETRY_DELAY = 1000; // in milliseconds
const MAX_RETRY_DELAY = 60000; // in milliseconds
const DEFAULT_MAX_RETRIES = 5;
const JITTER_FACTOR = 0.2; // 20% random jitter

// MAX_ERROR_ENVELOPE_BYTES is more than a LoonFS error envelope takes.
const MAX_ERROR_ENVELOPE_BYTES = 1 << 20;

// LoonFS returns an error as a JSON object with a code and a message. The
// check reads the start of a copy of the body, so the caller can still read
// the response.
async function hasErrorEnvelope(response: Response): Promise<boolean> {
    const reader = response.clone().body?.getReader();
    if (reader == null) {
        return false;
    }
    try {
        const decoder = new TextDecoder();
        let text = "";
        let size = 0;
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            size += chunk.value.byteLength;
            if (size > MAX_ERROR_ENVELOPE_BYTES) {
                return false;
            }
            text += decoder.decode(chunk.value, { stream: true });
        }
        const body = JSON.parse(text + decoder.decode());
        return typeof body?.code === "string" && typeof body?.message === "string";
    } catch {
        return false;
    } finally {
        // A cancelled copy keeps no more of the body in memory.
        void reader.cancel().catch(() => {});
    }
}

// An error response with the LoonFS error envelope is from LoonFS, and it
// asks for a resend with Retry-After. Any other error response, such as one
// from a proxy or a load balancer, is resent by its status. The two rules
// differ when one of Retry-After and a resent status is present without the
// other, so the check reads the body in that case alone.
async function isRetryableResponse(response: Response): Promise<boolean> {
    if (response.status < 400) {
        return false;
    }
    const hasRetryAfter = response.headers.has("retry-after");
    const hasResentStatus = [408, 429, 500, 502, 503, 504].includes(response.status);
    if (hasRetryAfter !== hasResentStatus && (await hasErrorEnvelope(response))) {
        return hasRetryAfter;
    }
    return hasResentStatus;
}

function addPositiveJitter(delay: number): number {
    const jitterMultiplier = 1 + Math.random() * JITTER_FACTOR;
    return delay * jitterMultiplier;
}

function addSymmetricJitter(delay: number): number {
    const jitterMultiplier = 1 + (Math.random() - 0.5) * JITTER_FACTOR;
    return delay * jitterMultiplier;
}

function getRetryDelayFromHeaders(response: Response, retryAttempt: number): number {
    const retryAfter = response.headers.get("Retry-After");
    if (retryAfter) {
        const retryAfterSeconds = parseInt(retryAfter, 10);
        if (!Number.isNaN(retryAfterSeconds) && retryAfterSeconds > 0) {
            return Math.min(retryAfterSeconds * 1000, MAX_RETRY_DELAY);
        }

        const retryAfterDate = new Date(retryAfter);
        if (!Number.isNaN(retryAfterDate.getTime())) {
            const delay = retryAfterDate.getTime() - Date.now();
            if (delay > 0) {
                return Math.min(Math.max(delay, 0), MAX_RETRY_DELAY);
            }
        }
    }

    const rateLimitReset = response.headers.get("X-RateLimit-Reset");
    if (rateLimitReset) {
        const resetTime = parseInt(rateLimitReset, 10);
        if (!Number.isNaN(resetTime)) {
            const delay = resetTime * 1000 - Date.now();
            if (delay > 0) {
                return addPositiveJitter(Math.min(delay, MAX_RETRY_DELAY));
            }
        }
    }

    return addSymmetricJitter(Math.min(INITIAL_RETRY_DELAY * 2 ** retryAttempt, MAX_RETRY_DELAY));
}

export async function requestWithRetries(
    requestFn: () => Promise<Response>,
    maxRetries: number = DEFAULT_MAX_RETRIES,
): Promise<Response> {
    let response: Response = await requestFn();

    for (let i = 0; i < maxRetries; ++i) {
        if (await isRetryableResponse(response)) {
            const delay = getRetryDelayFromHeaders(response, i);

            await new Promise((resolve) => setTimeout(resolve, delay));
            response = await requestFn();
        } else {
            break;
        }
    }
    return response!;
}
