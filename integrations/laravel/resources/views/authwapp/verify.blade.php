<!DOCTYPE html>
<html lang="{{ str_replace('_', '-', app()->getLocale()) }}">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="csrf-token" content="{{ csrf_token() }}">
    <title>{{ __('Verify your phone number') }}</title>
    <style>
        :root { color-scheme: light dark; --accent: #128c7e; --danger: #c0392b; }
        * { box-sizing: border-box; }
        body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem;
               font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
        main { width: 100%; max-width: 24rem; }
        h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
        p { margin: 0 0 1rem; }
        label { display: block; font-weight: 600; margin-bottom: .35rem; }
        input { width: 100%; padding: .7rem .8rem; font: inherit; border: 1px solid #8a8a8a; border-radius: .5rem; }
        input:focus-visible, button:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
        #code { letter-spacing: .4em; text-align: center; font-size: 1.3rem; }
        button { font: inherit; cursor: pointer; }
        button[type=submit] { width: 100%; margin-top: .9rem; padding: .75rem; border: 0; border-radius: .5rem;
                              background: var(--accent); color: #fff; font-weight: 600; }
        button:disabled { opacity: .55; cursor: not-allowed; }
        .link { background: none; border: 0; padding: 0; color: var(--accent); text-decoration: underline; }
        .row { display: flex; justify-content: space-between; gap: 1rem; margin-top: .9rem; font-size: .92rem; }
        #status { min-height: 1.5rem; margin-top: 1rem; font-weight: 600; }
        #status.error { color: var(--danger); }
        #status.success { color: var(--accent); }
        [hidden] { display: none !important; }
    </style>
</head>
<body>
<main>
    <h1>{{ __('Verify your phone number') }}</h1>

    <form id="send-form" novalidate>
        <p>{{ __('We will send you a code by WhatsApp.') }}</p>
        <label for="phone">{{ __('WhatsApp number') }}</label>
        <input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="32"
               placeholder="+33 6 12 34 56 78" required>
        <button type="submit">{{ __('Send the code') }}</button>
    </form>

    <form id="verify-form" novalidate hidden>
        <p id="sent-to"></p>
        <label for="code">{{ __('Verification code') }}</label>
        <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12"
               pattern="[0-9 ]*" required>
        <button type="submit">{{ __('Verify') }}</button>
        <div class="row">
            <button type="button" class="link" id="change">{{ __('Change number') }}</button>
            <button type="button" class="link" id="resend">{{ __('Send a new code') }}</button>
        </div>
    </form>

    <p id="status" role="status" aria-live="polite"></p>
</main>

<script>
(() => {
    const urls = { send: @json(route('authwapp.send')), verify: @json(route('authwapp.verify')) };
    const text = {
        sentTo: @json(__('Type the code sent by WhatsApp to')),
        resend: @json(__('Send a new code')),
        resendIn: @json(__('New code in')),
        expired: @json(__('Your session has expired. Reload the page and try again.')),
        network: @json(__('Network problem. Check your connection and try again.')),
        failed: @json(__('Something went wrong. Please try again.')),
    };

    const csrf = document.querySelector('meta[name="csrf-token"]').content;
    const sendForm = document.getElementById('send-form');
    const verifyForm = document.getElementById('verify-form');
    const phone = document.getElementById('phone');
    const code = document.getElementById('code');
    const resend = document.getElementById('resend');
    const status = document.getElementById('status');
    let timer = null;
    let left = 0; // seconds before a new code may be requested

    const say = (message, kind = '') => {
        status.textContent = message || '';
        status.className = kind;
    };

    const post = async (url, body) => {
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-CSRF-TOKEN': csrf,
                    'X-Requested-With': 'XMLHttpRequest',
                },
                body: JSON.stringify(body),
            });
        } catch {
            return { ok: false, data: { message: text.network } };
        }
        let data = {};
        try { data = await response.json(); } catch { /* not JSON: handled below */ }
        if (response.status === 419) data = { message: text.expired };
        if (!response.ok && !data.message) data.message = text.failed;
        return { ok: response.ok, data };
    };

    const showResend = () => {
        const clock = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
        resend.disabled = left > 0;
        resend.textContent = left > 0 ? text.resendIn + ' ' + clock : text.resend;
    };

    // Blocks "Send a new code" until the gateway accepts another request for this number.
    const holdResend = seconds => {
        clearInterval(timer);
        left = Math.max(0, Math.ceil(Number(seconds) || 0));
        showResend();
        if (left === 0) return;
        timer = setInterval(() => {
            left -= 1;
            showResend();
            if (left <= 0) clearInterval(timer);
        }, 1000);
    };

    const busy = (form, on) => {
        form.querySelectorAll('button, input').forEach(el => { el.disabled = on; });
        if (!on) showResend(); // the countdown, not the request, decides when a new code may be asked
    };

    const requestCode = async () => {
        say('');
        busy(sendForm, true);
        busy(verifyForm, true);
        const { ok, data } = await post(urls.send, { phone: phone.value });
        busy(sendForm, false);
        busy(verifyForm, false);

        if (ok) {
            document.getElementById('sent-to').textContent = text.sentTo + ' ' + phone.value.trim();
            sendForm.hidden = true;
            verifyForm.hidden = false;
            code.value = '';
            code.focus();
            say(data.message, 'success');
            holdResend(data.resend_in);
            return;
        }
        say(data.message, 'error');
        if (data.retry_after) holdResend(data.retry_after);
        (verifyForm.hidden ? phone : code).focus();
    };

    sendForm.addEventListener('submit', event => {
        event.preventDefault();
        if (phone.value.trim() !== '') requestCode();
    });

    resend.addEventListener('click', requestCode);

    document.getElementById('change').addEventListener('click', () => {
        clearInterval(timer);
        verifyForm.hidden = true;
        sendForm.hidden = false;
        say('');
        phone.focus();
    });

    verifyForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (code.value.trim() === '') return;
        say('');
        busy(verifyForm, true);
        const { ok, data } = await post(urls.verify, { code: code.value });
        busy(verifyForm, false);

        if (ok && data.verified === true) {
            clearInterval(timer);
            verifyForm.hidden = true;
            say(data.message, 'success');
            // Your application takes over from here, for example:
            // window.location.assign('/dashboard');
            return;
        }
        say(data.message, 'error');
        code.focus();
        code.select();
    });
})();
</script>
</body>
</html>
