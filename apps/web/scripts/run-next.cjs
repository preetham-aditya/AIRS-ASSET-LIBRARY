'use strict';

// Apply before loading Next, for both this process and its child workers.
process.env.NEXT_TELEMETRY_DISABLED = '1';
require('next/dist/bin/next');
