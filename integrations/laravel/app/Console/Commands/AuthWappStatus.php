<?php

namespace App\Console\Commands;

use App\Services\AuthWapp\AuthWappClient;
use App\Services\AuthWapp\AuthWappException;
use Illuminate\Console\Command;

/**
 * php artisan authwapp:status
 *
 * Checks that this application can reach the gateway with its API key,
 * and shows whether the gateway is connected to WhatsApp.
 */
class AuthWappStatus extends Command
{
    protected $signature = 'authwapp:status';

    protected $description = 'Show the state of the AuthWapp gateway and of its WhatsApp session';

    public function handle(AuthWappClient $authwapp): int
    {
        try {
            $session = $authwapp->session();
        } catch (AuthWappException $e) {
            $this->error('AuthWapp: '.$e->getMessage().' ['.$e->errorCode.']');

            if ($e->errorCode === 'gateway_unreachable') {
                $this->line('Is the gateway running ("npm start" in its folder), and is AUTHWAPP_URL right?');
            } elseif ($e->errorCode === 'unauthorized') {
                $this->line('AUTHWAPP_API_KEY must be the same here and in the .env file of the gateway.');
            }

            return self::FAILURE;
        }

        $connected = ($session['connected'] ?? false) === true;
        $limits = is_array($session['limits'] ?? null) ? $session['limits'] : [];

        $this->line('State        : '.($session['state'] ?? 'unknown').(($session['dry_run'] ?? false) ? ' (DRY_RUN: nothing is really sent)' : ''));
        $this->line('Number       : '.($session['number'] ?? '-'));
        $this->line('Version      : '.($session['version'] ?? '-'));
        $this->line('Sent (24 h)  : '.($limits['sent_last_24h'] ?? '-').' / '.($limits['max_per_day'] ?? '-'));

        if (is_array($session['restriction'] ?? null)) {
            $this->warn('WhatsApp is restricting this account: it may not be able to message new contacts.');
        }

        if (! $connected && is_string($session['hint'] ?? null)) {
            $this->warn($session['hint']);
        }

        return $connected ? self::SUCCESS : self::FAILURE;
    }
}
