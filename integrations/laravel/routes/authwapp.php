<?php

use App\Http\Controllers\AuthWappOtpController;
use Illuminate\Support\Facades\Route;

/*
|--------------------------------------------------------------------------
| AuthWapp: phone verification by WhatsApp
|--------------------------------------------------------------------------
|
| Load this file from routes/web.php, so the routes get the session and
| CSRF protection of the "web" middleware group:
|
|     require __DIR__.'/authwapp.php';
|
| The throttles below are per IP address (per account for signed-in users);
| the controller adds one per browser session and one for the whole site.
| They matter: a public form that sends WhatsApp messages to any number is
| exactly what spammers look for, and abuse gets your WhatsApp number banned.
| Add a CAPTCHA if the form is open to anonymous visitors, and behind a proxy
| or a CDN configure trusted proxies, or every visitor shares one address.
|
*/

Route::prefix('authwapp')->name('authwapp.')->group(function () {
    // Demo page. Remove it once the two endpoints below are wired into your own forms.
    Route::view('/', 'authwapp.verify')->name('form');

    Route::post('/send', [AuthWappOtpController::class, 'send'])
        ->middleware('throttle:3,1,authwapp-send')
        ->name('send');

    Route::post('/verify', [AuthWappOtpController::class, 'verify'])
        ->middleware('throttle:10,1,authwapp-verify')
        ->name('verify');

    // Official mode (WhatsApp Business Platform): the visitor sends the code to you.
    // Remove these two routes if the gateway does not run it.
    Route::post('/inbound/start', [AuthWappOtpController::class, 'startInbound'])
        ->middleware('throttle:3,1,authwapp-inbound')
        ->name('inbound.start');

    // Polled by the page every few seconds while the visitor sends the message.
    Route::post('/inbound/status', [AuthWappOtpController::class, 'inboundStatus'])
        ->middleware('throttle:40,1,authwapp-inbound-status')
        ->name('inbound.status');
});
