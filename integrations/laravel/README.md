# AuthWapp for Laravel

Phone verification by WhatsApp for a Laravel application, in a handful of files you copy into
your project. No Composer package, no migration: the gateway generates and checks the codes,
your application only asks it to.

Written for Laravel 9 to 12 (PHP 8.1+).

| File | Role |
|------|------|
| `config/authwapp.php` | Gateway address, API key, timeouts |
| `app/Services/AuthWapp/AuthWappClient.php` | Talks to the gateway: `send()`, `verify()`, `session()` |
| `app/Services/AuthWapp/AuthWappException.php` | What went wrong, in a form your code can act on |
| `app/Http/Controllers/AuthWappOtpController.php` | Two JSON endpoints: send a code, verify it |
| `routes/authwapp.php` | Their routes, throttled |
| `resources/views/authwapp/verify.blade.php` | A small demo page that uses them |
| `app/Console/Commands/AuthWappStatus.php` | `php artisan authwapp:status` |

Only the first three are required. Take the others as a starting point or write your own.

## Install

1. Copy the folders of this directory (`app`, `config`, `resources`, `routes`) into the root of
   your Laravel project. Nothing is overwritten: every file is new.

2. Add the gateway's address and key to your application's `.env`
   (the key is the `AUTHWAPP_API_KEY` line of the gateway's own `.env`, created by
   `npm run setup`):

   ```dotenv
   AUTHWAPP_URL=http://127.0.0.1:3000
   AUTHWAPP_API_KEY=the-key-of-your-gateway
   # Optional: accept numbers typed the national way ("06 12 34 56 78")
   AUTHWAPP_DEFAULT_COUNTRY_CODE=33
   ```

3. Load the routes at the end of `routes/web.php`:

   ```php
   require __DIR__.'/authwapp.php';
   ```

4. Check that Laravel reaches the gateway:

   ```bash
   php artisan config:clear
   php artisan authwapp:status
   ```

5. Open `/authwapp` in your browser and verify your own number.

## Use it in your own code

Type-hint the client anywhere Laravel resolves dependencies, or call `app(AuthWappClient::class)`:

```php
use App\Services\AuthWapp\AuthWappClient;
use App\Services\AuthWapp\AuthWappException;

public function sendLoginCode(Request $request, AuthWappClient $authwapp)
{
    $input = $request->validate(['phone' => ['required', 'string', 'max:32']]);

    try {
        $authwapp->send($input['phone'], 'login', app()->getLocale());
    } catch (AuthWappException $e) {
        // $e->errorCode: invalid_phone, not_on_whatsapp, rate_limited, not_connected, ...
        // isUserError() is false for anything the visitor cannot fix, the gateway's global caps included.
        return back()->withErrors(['phone' => $e->isUserError() ? $e->getMessage() : 'Please try again later.']);
    }

    return back()->with('status', 'Code sent.');
}

public function checkLoginCode(Request $request, AuthWappClient $authwapp)
{
    $input = $request->validate([
        'phone' => ['required', 'string', 'max:32'],
        'code' => ['required', 'string', 'max:16'],
    ]);

    if (! $authwapp->verify($input['phone'], $input['code'], 'login')) {
        return back()->withErrors(['code' => 'This code is incorrect or has expired.']);
    }

    // The person owns this number.
}
```

- `send($phone, $purpose, $locale)` returns `phone` (normalised), `expires_in` and `resend_in`.
- `verify()` returns `true` or `false`. It throws only when the check itself could not be made
  (gateway down, wrong key): an outage is never reported as "wrong code", and never as a pass.
- `verifyOrFail()` throws on a wrong code too, with the reason and `remainingAttempts()`.
- A code is tied to its `$purpose`. Use a different one for each flow (`login`, `signup`,
  `phone-verification`, `payment`...).

## What the bundled controller does

`POST /authwapp/send` takes `{ phone }`, `POST /authwapp/verify` takes `{ code }`. The number
being verified is kept in the session between the two steps, so the second step cannot be
pointed at another number from the browser. On success the verified number is stored in the
session for 15 minutes, and can be read once:

```php
use App\Http\Controllers\AuthWappOtpController;

$phone = AuthWappOtpController::verifiedPhone($request); // "+33612345678", or null

```

To act right away instead (mark the user's phone as verified, sign them in), fill in the
`verified()` method of the controller: two examples are in its comment. If you sign users in
there, call `$request->session()->regenerate()` as you would after any login.

Messages shown to visitors go through `__()`. To translate them, add them to
`lang/fr.json` (or your language):

```json
{
    "Verify your phone number": "Vérifiez votre numéro de téléphone",
    "We will send you a code by WhatsApp.": "Nous allons vous envoyer un code par WhatsApp.",
    "WhatsApp number": "Numéro WhatsApp",
    "Send the code": "Envoyer le code",
    "Verification code": "Code de vérification",
    "Verify": "Vérifier",
    "Change number": "Changer de numéro",
    "Send a new code": "Renvoyer un code",
    "New code in": "Nouveau code dans",
    "Type the code sent by WhatsApp to": "Saisissez le code envoyé par WhatsApp au",
    "We sent a code to your WhatsApp.": "Nous vous avons envoyé un code sur WhatsApp.",
    "Your number is verified.": "Votre numéro est vérifié.",
    "Request a code first.": "Demandez d'abord un code.",
    "We cannot send a code right now. Please try again in a moment.": "Impossible d'envoyer un code pour le moment. Réessayez dans un instant.",
    "This phone number is not valid. Include the country code, for example +33 6 12 34 56 78.": "Ce numéro n'est pas valide. Indiquez l'indicatif du pays, par exemple +33 6 12 34 56 78.",
    "This number does not have a WhatsApp account.": "Ce numéro n'a pas de compte WhatsApp.",
    "Please wait a moment before asking for a new code.": "Patientez un instant avant de demander un nouveau code.",
    "This code is incorrect.": "Ce code est incorrect.",
    "This code has expired. Ask for a new one.": "Ce code a expiré. Demandez-en un nouveau.",
    "Too many incorrect attempts. Ask for a new code.": "Trop de tentatives incorrectes. Demandez un nouveau code.",
    "Something went wrong. Please try again.": "Une erreur est survenue. Veuillez réessayer.",
    "Your session has expired. Reload the page and try again.": "Votre session a expiré. Rechargez la page et réessayez.",
    "Network problem. Check your connection and try again.": "Problème de réseau. Vérifiez votre connexion et réessayez."
}
```

## Official mode: the visitor sends the code

When the gateway runs its official mode (see "Official mode" in the gateway's README), the
controller offers a second way that sends nothing from your number:

| Route | Body | Answer |
|---|---|---|
| `POST /authwapp/inbound/start` | `{ phone? }` | `code`, `whatsapp_url`, `expires_in` |
| `POST /authwapp/inbound/status` | `{}` | `{ verified: false }` while waiting, then `{ verified: true, phone }` |

Show the code with a button that opens `whatsapp_url`, then ask for the status every few
seconds:

```js
const post = (url, body = {}) => fetch(url, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-CSRF-TOKEN': document.querySelector('meta[name="csrf-token"]').content,
  },
  body: JSON.stringify(body),
}).then(response => response.json())

const started = await post('/authwapp/inbound/start')
// show started.code, and a link: <a href={started.whatsapp_url}>Send it on WhatsApp</a>

const timer = setInterval(async () => {
  const result = await post('/authwapp/inbound/status')
  if (result.verified) {
    clearInterval(timer)
    // result.phone is verified; AuthWappOtpController::verifiedPhone() returns it on the server
  } else if (result.error) {
    clearInterval(timer) // expired: offer to start again
  }
}, 3000)
```

Pass `phone` to `/authwapp/inbound/start` when you already know the number (sign-in,
changing a number): only a message from that number then counts. The verified number ends up
in the same place as with a code, so `verifiedPhone()` and `verified()` work for both ways.

From your own code: `$authwapp->startInbound('login', $phone)` and
`$authwapp->inboundStatus($id)` (null while waiting, the number once verified).

If the gateway does not run the official mode, remove the two `inbound` routes.

## Before going live

- **Throttle the send endpoint hard.** The bundled routes allow 3 requests per minute per
  visitor. For a form open to anonymous visitors, add a CAPTCHA: a page that sends WhatsApp
  messages to any number will be abused, and abuse gets your number banned.
- **Never expose the gateway or its key to the browser.** The browser talks to your Laravel
  routes; only PHP talks to the gateway.
- **Remove the demo page** (`Route::view('/', ...)` in `routes/authwapp.php`) once your own
  forms use the two endpoints.
- **Phone numbers.** The gateway wants international numbers. `AUTHWAPP_DEFAULT_COUNTRY_CODE`
  covers the simple case of a single-country audience: any number that does not start with `+`
  or `00` is taken as national. For anything more, validate with
  [libphonenumber](https://github.com/giggsey/libphonenumber-for-php) or an input widget that
  outputs E.164 numbers.
- **Have a fallback.** When the gateway answers `not_connected` or `account_restricted`, the
  controller shows a generic message and reports the exception to your logs. Decide what your
  users should do then (email code, SMS, try later).

## Testing your application

The client uses Laravel's HTTP client, so `Http::fake()` works as usual:

```php
Http::fake([
    '*/api/v1/otp/send' => Http::response(['ok' => true, 'phone' => '+33612345678', 'purpose' => 'login', 'expires_in' => 300, 'resend_in' => 60, 'message_id' => 'TEST']),
    '*/api/v1/otp/verify' => Http::response(['ok' => true, 'verified' => true, 'phone' => '+33612345678', 'purpose' => 'login']),
]);
```

For end-to-end tests without WhatsApp, start the gateway with `DRY_RUN=true`: it prints the
message instead of sending it.
