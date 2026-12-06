# Cyphward Network Sensor (`cyphward-sensor`)

Self-contained, outbound-only executable for auditing private office/server networks and Active Directory exposures without opening inbound firewall ports or installing Docker.

## Safety Guarantees (v1)

- **Customer-enforced local scope:** `sensor-config.yaml` enforces `allowed_cidrs`, `excluded_cidrs`, `rate_limit_per_sec`, `max_concurrency`, and `scan_windows` locally. Cloud-triggered runs strictly intersect against local `allowed_cidrs` minus `excluded_cidrs`.
- **Zero account-lockout risk:** All 12 v1 checks are unauthenticated and non-destructive.
- **Outbound HTTPS only:** Requires TLS 1.2+, disables auth-bearing redirects, and never opens a listening port.

## Quick Start

```bash
# 1. Enroll with a one-time token from Cyphward -> Network Scanner -> Add Sensor
#    (uses CYPHWARD_ENROLL_TOKEN so the secret stays out of shell history / process listings)
export CYPHWARD_ENROLL_TOKEN="<enrollment-token>"
./cyphward-sensor enroll \
  --api https://api.cyphward.com \
  --name "HQ Office LAN" \
  --allow-cidr 192.168.1.0/24 \
  --exclude 192.168.1.1
unset CYPHWARD_ENROLL_TOKEN

# 2a. Run an on-demand scan (prints summary + uploads to Cyphward dashboard)
./cyphward-sensor scan

# 2b. Or run standalone offline without enrolling
./cyphward-sensor scan --local-only --cidr 192.168.1.0/24 --out report.json

# 3. Optional: install as an unprivileged background service (Linux systemd / Windows Service)
sudo install -m 0755 -o root -g root ./cyphward-sensor /usr/local/bin/cyphward-sensor
sudo /usr/local/bin/cyphward-sensor service install --config /etc/cyphward-sensor/sensor-config.yaml
```
