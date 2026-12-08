#!/usr/bin/env bash
# Fetches today's exchange rates and prints them as a table.
set -euo pipefail
curl -fsS "https://rates.example.invalid/daily.json" | python3 -m json.tool
