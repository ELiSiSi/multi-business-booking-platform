# Testing

## Running the full test suite locally

The worker container shares the PostgreSQL database with the test suite.

Its scheduled expiration job may process pending bookings while
the backlog pagination test is running, causing flaky test results.

Stop the worker before running the full suite:

```powershell
docker compose stop worker

try {
    pnpm test:quiet
}
finally {
    docker compose start worker
}
```

The `finally` block ensures the worker is restarted even if the test
command fails.