@echo off
title Jarvis
cd /d "%~dp0"
python server.py
if errorlevel 1 pause
