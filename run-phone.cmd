@echo off
rem 用手机上的 ServLlama 模型跑 my-workshop（不改默认的云端配置）
rem 前置：手机 ServLlama 已启动服务器（8080），电脑已建隧道 phone-llm forward 8080 18080
set MY_WORKSHOP_CONFIG=%~dp0config.phone.json
node "%~dp0src\main.mjs" %*
