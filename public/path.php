<?php
// Where the app folder lives. It must be outside the IIS site root.
define('APP_DIR', getenv('UNRAID_DASH_APP') ?: __DIR__ . '/../app');
