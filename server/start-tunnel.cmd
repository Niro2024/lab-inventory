@echo off
rem Starts only the public tunnel, in the background. Safe to double-click: if it already runs, nothing happens.
cd /d "%~dp0.."
start "" "C:\Users\adi\AppData\Local\Programs\Python\Python313\pythonw.exe" server\tunnel.py
