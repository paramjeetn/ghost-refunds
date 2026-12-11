set windows-shell := ["powershell.exe", "-NoLogo", "-NoProfile", "-Command"]

npm := if os_family() == "windows" { "npm.cmd" } else { "npm" }

# List available commands.
default:
    @just --list

# Start TrueForge and the refund simulator.
demo:
    {{npm}} run demo

# Start the simulator and operator dashboard.
start:
    {{npm}} start

# Run the automated tests.
test:
    {{npm}} test

# Rehearse the incident with synthetic data and a simulated approval.
rehearse:
    {{npm}} run rehearse

# Run the tests and the credential-free rehearsal.
check: test rehearse
