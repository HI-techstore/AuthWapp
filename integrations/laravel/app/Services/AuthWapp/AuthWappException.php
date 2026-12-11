<?php

namespace App\Services\AuthWapp;

use RuntimeException;
use Throwable;

/**
 * Any failure reported by the AuthWapp gateway, or while trying to reach it.
 *
 * $errorCode is the gateway's stable, machine-readable code. The most useful ones:
 *
 *   invalid_phone, not_on_whatsapp          the number cannot receive a code
 *   rate_limited                            too many codes; see retryAfter()
 *   invalid_code, code_expired,
 *   too_many_attempts                       the verification did not pass
 *   not_connected, account_restricted,
 *   send_timeout, gateway_unreachable, ...  the gateway cannot send right now
 */
class AuthWappException extends RuntimeException
{
    /** Failures the person typing the number or the code can fix themselves. */
    private const USER_ERRORS = [
        'invalid_phone',
        'not_on_whatsapp',
        'rate_limited',
        'invalid_code',
        'code_expired',
        'too_many_attempts',
    ];

    /**
     * @param  string  $errorCode  the gateway's error code
     * @param  int  $status  HTTP status of the answer, 0 when the gateway could not be reached
     * @param  array<string, mixed>  $data  the full JSON answer
     */
    public function __construct(
        public readonly string $errorCode,
        string $message,
        public readonly int $status = 0,
        public readonly array $data = [],
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    /**
     * True when the user can fix the problem; false when it is yours (gateway down, bad key, ...).
     * The gateway's global sending caps are yours too: they protect your WhatsApp number.
     */
    public function isUserError(): bool
    {
        if ($this->errorCode === 'rate_limited'
            && in_array($this->data['limit'] ?? null, ['minute_limit', 'daily_limit'], true)) {
            return false;
        }

        return in_array($this->errorCode, self::USER_ERRORS, true);
    }

    /** Seconds to wait before asking for a new code (rate_limited only). */
    public function retryAfter(): ?int
    {
        $value = $this->data['retry_after'] ?? null;

        return is_numeric($value) ? (int) $value : null;
    }

    /** Guesses left before the code is destroyed (invalid_code and too_many_attempts only). */
    public function remainingAttempts(): ?int
    {
        $value = $this->data['remaining_attempts'] ?? null;

        return is_numeric($value) ? (int) $value : null;
    }
}
