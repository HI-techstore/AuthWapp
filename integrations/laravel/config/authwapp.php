<?php

return [

    /*
    |--------------------------------------------------------------------------
    | Gateway address
    |--------------------------------------------------------------------------
    |
    | Where your AuthWapp gateway listens. Only this application talks to it:
    | keep it on a private address (127.0.0.1 when both run on the same server).
    | On another machine, use an https:// address: over plain HTTP the API key
    | and the phone numbers would cross the network in clear.
    |
    */

    'url' => env('AUTHWAPP_URL', 'http://127.0.0.1:3000'),

    /*
    |--------------------------------------------------------------------------
    | API key
    |--------------------------------------------------------------------------
    |
    | The AUTHWAPP_API_KEY of the gateway's own .env file. It must never reach
    | the browser: call the gateway from PHP only.
    |
    */

    'key' => env('AUTHWAPP_API_KEY'),

    /*
    |--------------------------------------------------------------------------
    | Timeouts (seconds)
    |--------------------------------------------------------------------------
    |
    | Sending a code waits for WhatsApp to acknowledge the message, which the
    | gateway itself gives up on after 15 seconds by default.
    |
    */

    'timeout' => (int) env('AUTHWAPP_TIMEOUT', 25),

    'connect_timeout' => (int) env('AUTHWAPP_CONNECT_TIMEOUT', 3),

    /*
    |--------------------------------------------------------------------------
    | Default country calling code (optional)
    |--------------------------------------------------------------------------
    |
    | The gateway only accepts international numbers (+33612345678). Set this
    | to your country calling code (for instance 33) to also accept numbers typed
    | the national way: "06 12 34 56 78" then becomes "+33612345678".
    | Numbers starting with "+" or "00" are always left as they are.
    |
    */

    'default_country_code' => env('AUTHWAPP_DEFAULT_COUNTRY_CODE'),

    /*
    |--------------------------------------------------------------------------
    | Codes per hour, whole site
    |--------------------------------------------------------------------------
    |
    | How many codes the bundled form may request per hour, all visitors
    | together. Keep it well under the gateway's MAX_PER_DAY, so that abuse of
    | the form cannot spend the whole day's messages. 0 disables this limit.
    |
    */

    'max_sends_per_hour' => (int) env('AUTHWAPP_MAX_SENDS_PER_HOUR', 60),

];
