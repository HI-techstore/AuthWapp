<?php

namespace App\Http\Controllers;

use App\Services\AuthWapp\AuthWappClient;
use App\Services\AuthWapp\AuthWappException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;

/**
 * Phone verification, in either of two ways:
 *
 *   By a code sent to the visitor (linked-device mode)
 *     POST /authwapp/send            { phone }   a code is sent by WhatsApp
 *     POST /authwapp/verify          { code }    the code is checked
 *
 *   By a message the visitor sends (official mode, WhatsApp Business Platform)
 *     POST /authwapp/inbound/start   { phone? }  returns a code and a WhatsApp link to show
 *     POST /authwapp/inbound/status  {}          poll until the message has arrived
 *
 * Once a code is accepted, the verified number is kept in the session for a few minutes.
 * Read it with AuthWappOtpController::verifiedPhone($request), which checks that it is
 * still valid and uses it up. To act right away instead, see verified().
 */
class AuthWappOtpController extends Controller
{
    /** A code requested here cannot be used for anything else. */
    private const PURPOSE = 'phone-verification';

    /** How long a verified number stays usable in the session. */
    private const VERIFIED_FOR_SECONDS = 900;

    public function send(Request $request, AuthWappClient $authwapp): JsonResponse
    {
        $input = $request->validate([
            'phone' => ['required', 'string', 'max:32'],
        ]);

        if ($this->sendBudgetExceeded($request)) {
            return response()->json([
                'error' => 'rate_limited',
                'message' => __('Please wait a moment before asking for a new code.'),
            ], 429);
        }

        try {
            $sent = $authwapp->send($input['phone'], self::PURPOSE, app()->getLocale());
        } catch (AuthWappException $e) {
            return $this->failure($e);
        }

        // The number being verified lives on the server: the second step never trusts one sent by the browser.
        $request->session()->put('authwapp.pending', $sent['phone']);
        $request->session()->forget('authwapp.verified');

        return response()->json([
            'message' => __('We sent a code to your WhatsApp.'),
            'expires_in' => $sent['expires_in'],
            'resend_in' => $sent['resend_in'],
        ]);
    }

    public function verify(Request $request, AuthWappClient $authwapp): JsonResponse
    {
        $input = $request->validate([
            'code' => ['required', 'string', 'max:16'],
        ]);

        $phone = $request->session()->get('authwapp.pending');

        if (! is_string($phone) || $phone === '') {
            return response()->json(['message' => __('Request a code first.')], 422);
        }

        try {
            $authwapp->verifyOrFail($phone, $input['code'], self::PURPOSE);
        } catch (AuthWappException $e) {
            return $this->failure($e);
        }

        $this->markVerified($request, $phone);

        return response()->json([
            'verified' => true,
            'phone' => $phone,
            'message' => __('Your number is verified.'),
        ]);
    }

    public function startInbound(Request $request, AuthWappClient $authwapp): JsonResponse
    {
        $input = $request->validate([
            'phone' => ['nullable', 'string', 'max:32'],
        ]);

        if ($this->sendBudgetExceeded($request)) {
            return response()->json([
                'error' => 'rate_limited',
                'message' => __('Please wait a moment before trying again.'),
            ], 429);
        }

        try {
            $started = $authwapp->startInbound(self::PURPOSE, $input['phone'] ?? null, app()->getLocale());
        } catch (AuthWappException $e) {
            return $this->failure($e);
        }

        // The id stays on the server: the browser only gets what it must show.
        $request->session()->put('authwapp.inbound', $started['id']);
        $request->session()->forget('authwapp.verified');

        return response()->json([
            'code' => $started['code'],
            'whatsapp_url' => $started['whatsapp_url'],
            'business_number' => $started['business_number'],
            'expires_in' => $started['expires_in'],
            'message' => __('Send us the code on WhatsApp to verify your number.'),
        ]);
    }

    public function inboundStatus(Request $request, AuthWappClient $authwapp): JsonResponse
    {
        $id = $request->session()->get('authwapp.inbound');

        if (! is_string($id) || $id === '') {
            return response()->json(['message' => __('Start the verification first.')], 422);
        }

        try {
            $phone = $authwapp->inboundStatus($id);
        } catch (AuthWappException $e) {
            if ($e->errorCode === 'code_expired') {
                $request->session()->forget('authwapp.inbound');
            }

            return $this->failure($e);
        }

        if ($phone === null) {
            return response()->json(['verified' => false, 'status' => 'pending']);
        }

        $request->session()->forget('authwapp.inbound');
        $this->markVerified($request, $phone);

        return response()->json([
            'verified' => true,
            'phone' => $phone,
            'message' => __('Your number is verified.'),
        ]);
    }

    /** Both ways end here once the person has proved they own $phone. */
    private function markVerified(Request $request, string $phone): void
    {
        // A session that gains a verified number gets a new identifier, like one that signs in.
        $request->session()->regenerate();
        $request->session()->forget('authwapp.pending');
        $request->session()->put('authwapp.verified', [
            'phone' => $phone,
            'user' => $request->user()?->getAuthIdentifier(),
            'until' => time() + self::VERIFIED_FOR_SECONDS,
        ]);

        $this->verified($request, $phone);
    }

    /**
     * The number this visitor has just verified, or null. It can be read once: it is removed from
     * the session here, it expires after VERIFIED_FOR_SECONDS, and it is ignored when another
     * account has signed in since the verification.
     */
    public static function verifiedPhone(Request $request): ?string
    {
        $verified = $request->session()->pull('authwapp.verified');

        if (! is_array($verified) || ! is_string($verified['phone'] ?? null)) {
            return null;
        }

        if (($verified['until'] ?? 0) < time()) {
            return null;
        }

        if (($verified['user'] ?? null) !== $request->user()?->getAuthIdentifier()) {
            return null;
        }

        return $verified['phone'];
    }

    /**
     * Called once the person has proved they own $phone (international format, e.g. +33612345678).
     * Put your own logic here. The usual case is marking the phone of the signed-in user as verified:
     *
     *   $request->user()->forceFill([
     *       'phone' => $phone,
     *       'phone_verified_at' => now(),
     *   ])->save();
     *
     * Give the "phone" column a unique index, so two accounts can never claim the same number.
     *
     * Signing in by phone number needs more care than this hook gives: use a controller of its own
     * with its own purpose ("login"), look the account up with
     * where('phone', $phone)->whereNotNull('phone_verified_at'), answer the same way whether or not
     * an account exists, and call $request->session()->regenerate() after Auth::login().
     */
    protected function verified(Request $request, string $phone): void
    {
        //
    }

    /**
     * Limits that the per-address throttle of the routes cannot give: one per browser session, and
     * one for the whole site, so that a visitor changing address cannot spend the day's messages.
     */
    private function sendBudgetExceeded(Request $request): bool
    {
        $limits = [
            'authwapp:session:'.$request->session()->getId() => [5, 600],
            'authwapp:site' => [(int) config('authwapp.max_sends_per_hour', 60), 3600],
        ];

        foreach ($limits as $key => [$max]) {
            if ($max > 0 && RateLimiter::tooManyAttempts($key, $max)) {
                return true;
            }
        }

        foreach ($limits as $key => [, $seconds]) {
            RateLimiter::hit($key, $seconds);
        }

        return false;
    }

    /**
     * Turns a gateway failure into an answer for the person filling in the form.
     * Problems they cannot fix (gateway down, wrong API key, ...) are reported to
     * your logs and shown as a generic message: no internal detail leaks to the page.
     */
    private function failure(AuthWappException $e): JsonResponse
    {
        if (! $e->isUserError()) {
            report($e);

            return response()->json([
                'error' => 'unavailable',
                'message' => __('We cannot send a code right now. Please try again in a moment.'),
            ], 503);
        }

        $message = match ($e->errorCode) {
            'invalid_phone' => __('This phone number is not valid. Include the country code, for example +33 6 12 34 56 78.'),
            // Same answer as an invalid number: the form must not tell strangers who has WhatsApp.
            'not_on_whatsapp' => __('This phone number is not valid. Include the country code, for example +33 6 12 34 56 78.'),
            'rate_limited' => __('Please wait a moment before asking for a new code.'),
            'invalid_code' => __('This code is incorrect.'),
            'code_expired' => __('This code has expired. Ask for a new one.'),
            'too_many_attempts' => __('Too many incorrect attempts. Ask for a new code.'),
            default => __('Something went wrong. Please try again.'),
        };

        return response()->json(array_filter([
            'error' => $e->errorCode === 'not_on_whatsapp' ? 'invalid_phone' : $e->errorCode,
            'message' => $message,
            'retry_after' => $e->retryAfter(),
            'remaining_attempts' => $e->remainingAttempts(),
        ], fn ($value) => $value !== null), $e->errorCode === 'rate_limited' ? 429 : 422);
    }
}
