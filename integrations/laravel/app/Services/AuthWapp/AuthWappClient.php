<?php

namespace App\Services\AuthWapp;

use GuzzleHttp\Exception\TransferException;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;

/**
 * Client for the AuthWapp gateway.
 *
 * The gateway generates the code, sends it by WhatsApp and checks it:
 * this application never sees the code and has nothing to store.
 *
 *     $authwapp = app(AuthWappClient::class);
 *
 *     $authwapp->send('+33612345678', 'login');
 *
 *     if ($authwapp->verify('+33612345678', $request->input('code'), 'login')) {
 *         // the person owns this number
 *     }
 *
 * It configures itself from config/authwapp.php, so it can be type-hinted anywhere
 * (controllers, jobs, commands) without registering a service provider.
 */
class AuthWappClient
{
    /** Verification answers that mean "wrong code", as opposed to a gateway or network problem. */
    private const CODE_ERRORS = ['invalid_code', 'code_expired', 'too_many_attempts'];

    private string $url;

    private string $key;

    private int $timeout;

    private int $connectTimeout;

    private string $defaultCountryCode;

    public function __construct(
        ?string $url = null,
        ?string $key = null,
        ?int $timeout = null,
        ?int $connectTimeout = null,
        ?string $defaultCountryCode = null,
    ) {
        $this->url = rtrim((string) ($url ?? config('authwapp.url', 'http://127.0.0.1:3000')), '/');
        $this->key = trim((string) ($key ?? config('authwapp.key', '')));
        $this->timeout = max(1, (int) ($timeout ?? config('authwapp.timeout', 25)));
        $this->connectTimeout = max(1, (int) ($connectTimeout ?? config('authwapp.connect_timeout', 3)));
        $this->defaultCountryCode = (string) preg_replace(
            '/\D+/',
            '',
            (string) ($defaultCountryCode ?? config('authwapp.default_country_code', ''))
        );
    }

    /**
     * Sends a verification code to a WhatsApp number.
     *
     * A code is tied to its number and its purpose: one requested for "login"
     * cannot be used for "payment". Asking again replaces the previous code.
     *
     * @param  string  $purpose  a short label: letters, digits, "-" or "_" (32 characters at most)
     * @param  string|null  $locale  language of the message (en, fr); the gateway's default when null
     * @return array{phone: string, purpose: string, expires_in: int, resend_in: int, message_id: string}
     *
     * @throws AuthWappException
     */
    public function send(string $phone, string $purpose = 'default', ?string $locale = null): array
    {
        $payload = ['phone' => $this->normalizePhone($phone), 'purpose' => $purpose];

        if ($locale !== null && $locale !== '') {
            $payload['locale'] = $locale;
        }

        return $this->post('/api/v1/otp/send', $payload);
    }

    /**
     * Checks a code. True when it is correct; the code is then used up.
     * False when it is wrong, expired or already used.
     *
     * @throws AuthWappException when the check itself could not be done (gateway down, invalid number, ...)
     */
    public function verify(string $phone, string $code, string $purpose = 'default'): bool
    {
        try {
            $this->verifyOrFail($phone, $code, $purpose);
        } catch (AuthWappException $e) {
            if (in_array($e->errorCode, self::CODE_ERRORS, true)) {
                return false;
            }

            throw $e;
        }

        return true;
    }

    /**
     * Same as verify(), but a wrong code throws too. The exception says why
     * (invalid_code, code_expired, too_many_attempts) and how many guesses are left.
     *
     * @throws AuthWappException
     */
    public function verifyOrFail(string $phone, string $code, string $purpose = 'default'): void
    {
        $data = $this->post('/api/v1/otp/verify', [
            'phone' => $this->normalizePhone($phone),
            'code' => $code,
            'purpose' => $purpose,
        ]);

        // Never treat anything but an explicit confirmation as a pass.
        if (($data['verified'] ?? null) !== true) {
            throw new AuthWappException('gateway_error', 'Unexpected answer from the AuthWapp gateway.', 200, $data);
        }
    }

    /**
     * State of the gateway and of its WhatsApp session.
     *
     * @return array<string, mixed> state, connected, number, hint, limits, ...
     *
     * @throws AuthWappException
     */
    public function session(): array
    {
        return $this->handle(fn (PendingRequest $http) => $http->get('/api/v1/session'));
    }

    /**
     * Official mode: starts a verification by inbound message. Show the visitor the
     * returned "code" and a button to "whatsapp_url"; they send the message, and
     * inboundStatus() then tells you which number it came from.
     *
     * @param  string|null  $phone  when given, only a message from this number counts
     * @return array{id: string, code: string, text: string, whatsapp_url: string, business_number: string, purpose: string, expires_in: int}
     *
     * @throws AuthWappException
     */
    public function startInbound(string $purpose = 'default', ?string $phone = null, ?string $locale = null): array
    {
        $payload = ['purpose' => $purpose];

        if ($phone !== null && $phone !== '') {
            $payload['phone'] = $this->normalizePhone($phone);
        }

        if ($locale !== null && $locale !== '') {
            $payload['locale'] = $locale;
        }

        return $this->post('/api/v1/inbound/start', $payload);
    }

    /**
     * Result of a verification by inbound message: null while the visitor has not sent
     * the message yet, the verified number (+33612345678) once they have. A verified
     * result is handed out once.
     *
     * @throws AuthWappException code_expired when it expired or was already collected
     */
    public function inboundStatus(string $id): ?string
    {
        $data = $this->post('/api/v1/inbound/status', ['id' => $id]);

        if (($data['status'] ?? null) === 'pending') {
            return null;
        }

        // Never treat anything but an explicit confirmation as a pass.
        if (($data['verified'] ?? null) !== true || ! is_string($data['phone'] ?? null)) {
            throw new AuthWappException('gateway_error', 'Unexpected answer from the AuthWapp gateway.', 200, $data);
        }

        return $data['phone'];
    }

    /**
     * Puts a phone number in the international format the gateway expects.
     *
     * Numbers starting with "+" or "00" are already international. Any other number is
     * national: with a default country code configured, one leading 0 is dropped and
     * the country code is added ("06 12 34 56 78" becomes "+33612345678" with code 33).
     * Without one it is refused: guessing a country would send the code to a stranger.
     *
     * @throws AuthWappException invalid_phone
     */
    public function normalizePhone(string $phone): string
    {
        // "+33 (0)6 12 34 56 78": the zero in brackets is not part of the international number.
        $compact = (string) preg_replace('/\(\s*0\s*\)/', '', trim($phone));
        $compact = (string) preg_replace('/[\s().\-]+/', '', $compact);

        if (str_starts_with($compact, '+') || str_starts_with($compact, '00')) {
            return $compact;
        }

        if ($compact === '' || $this->defaultCountryCode === '' || ! ctype_digit($compact)) {
            throw new AuthWappException('invalid_phone', 'Write the number in international format, for example +33612345678.', 422);
        }

        return '+'.$this->defaultCountryCode.preg_replace('/^0/', '', $compact);
    }

    /** The gateway address without any credentials it may carry, for messages and logs. */
    private function safeUrl(): string
    {
        $parts = parse_url($this->url);

        if (! is_array($parts) || ! isset($parts['host'])) {
            return 'the configured address';
        }

        return ($parts['scheme'] ?? 'http').'://'.$parts['host'].(isset($parts['port']) ? ':'.$parts['port'] : '');
    }

    /**
     * @param  array<string, mixed>  $payload
     * @return array<string, mixed>
     */
    private function post(string $path, array $payload): array
    {
        return $this->handle(fn (PendingRequest $http) => $http->post($path, $payload));
    }

    /**
     * @param  callable(PendingRequest): Response  $send
     * @return array<string, mixed>
     */
    private function handle(callable $send): array
    {
        if ($this->key === '') {
            throw new AuthWappException('not_configured', 'AUTHWAPP_API_KEY is not set in the .env file of this application.');
        }

        try {
            $response = $send(
                Http::baseUrl($this->url)
                    ->withToken($this->key)
                    ->acceptJson()
                    ->asJson()
                    ->connectTimeout($this->connectTimeout)
                    ->timeout($this->timeout)
            );
        } catch (ConnectionException|TransferException $e) {
            // Refused connection, timeout, DNS failure... nothing came back from the gateway.
            throw new AuthWappException(
                'gateway_unreachable',
                'The AuthWapp gateway cannot be reached at '.$this->safeUrl().'.',
                0,
                [],
                $e,
            );
        }

        $data = $response->json();
        $data = is_array($data) ? $data : [];

        if ($response->successful() && ($data['ok'] ?? null) === true) {
            return $data;
        }

        throw new AuthWappException(
            is_string($data['error'] ?? null) ? $data['error'] : 'gateway_error',
            is_string($data['message'] ?? null)
                ? $data['message']
                : 'Unexpected answer from the AuthWapp gateway (HTTP '.$response->status().').',
            $response->status(),
            $data,
        );
    }
}
