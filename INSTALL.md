# Установка Голосовой ассистент «Валера» для DSH

Пакет: `dsh-plugin-voice-dialog` · версия `1.54.0` · совместимость с DSH `^0.4.0-rc.1`. Для DSH 0.4 требуется Node.js 24.22.3+ (или 26.13.1+).

## Требования

- Windows 10/11 x64 (скрипты установки движков только для Windows; код переносим).
- Python 3.10+ и около 3 ГБ диска для локальных голосовых движков/моделей.
- Микрофон и локальный CPU; GPU не требуется.

## 1. Установка из GitHub Release (рекомендуется)

1. Скачайте на странице релизов
   [`dsh-plugin-voice-dialog-1.54.0.tgz`](https://github.com/alexeybratilov-hub/dsh-plugin-voice-dialog/releases/latest) и файл
   `SHA256SUMS` из того же релиза.
2. Проверьте целостность архива. В PowerShell:

   ```powershell
   $file = '.\dsh-plugin-voice-dialog-1.54.0.tgz'
   (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
   Select-String -Path .\SHA256SUMS -Pattern ([regex]::Escape('dsh-plugin-voice-dialog-1.54.0.tgz'))
   ```

   Строка в `SHA256SUMS` должна содержать тот же SHA-256 (сравнение без учёта регистра).
   В Linux/macOS: `sha256sum -c SHA256SUMS`.
3. Установите пакет в профиль DSH (обычно `desktop`):

   ```powershell
   dsh plugin --profile desktop add .\dsh-plugin-voice-dialog-1.54.0.tgz
   ```

   Для другого профиля замените `desktop` на его имя. Если команда `dsh` недоступна в PATH, используйте Plugin Manager в DSH (Plugins → добавить плагин → локальный путь) или `plugin_manager` `action: install_bundle` с абсолютным путём к распакованной папке/архиву.
4. Перезапустите DSH (для клиентских плагинов также обновите страницу). В Plugins или через `plugin_manager list_plugins` убедитесь, что строка плагина активна (`active`).
5. Проверьте работу:
   - `npm run doctor` — все пункты должны быть с ✔.
   - Откройте «Валера» в DSH и проверьте статус/микрофон в отдельном окне.

## 2. Установка из исходников

```powershell
git clone https://github.com/alexeybratilov-hub/dsh-plugin-voice-dialog.git
cd dsh-plugin-voice-dialog
dsh plugin --profile desktop add .
```

Для разработки/сборки: npm test (18 тестов); npm run doctor; сборка пакета: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-package.ps1.

## 3. Что нужно знать после установки

- После установки пакета выполните голосовые setup-скрипты из `docs/INSTALL.md`: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File engine/tts/setup.ps1` и `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/setup-models.ps1` (модели и venv в GitHub-архив не входят).
- Версия 1.54.0 работает в отдельном окне Валеры; в основном UI остаётся пункт «Валера» в боковой панели. Подробности настроек — в README и в окне Валеры.
- Модели/рантаймы исключены из git; для установки из релиза скачайте `.tgz`, затем запустите setup-скрипты для движков.

## 4. Обновление и удаление

- **Обновление из релиза:** скачайте новый `.tgz` и `SHA256SUMS`, проверьте хеш. Если DSH не предлагает обновить пакет сам, удалите старую версию и установите новую:

  ```powershell
  dsh plugin --profile desktop remove dsh-plugin-voice-dialog
  dsh plugin --profile desktop add .\dsh-plugin-voice-dialog-1.54.0.tgz
  ```

  Пользовательские данные плагина при этом обычно сохраняются (см. раздел «Безопасность и данные»).
- **Обновление из git:** `git pull` в каталоге плагина, затем `dsh plugin --profile desktop add .` или перезагрузка профиля.
- **Удаление:** `dsh plugin --profile desktop remove dsh-plugin-voice-dialog`; при необходимости удалите данные плагина вручную (см. ниже).

## 5. Безопасность и данные

- Распознавание и озвучка выполняются локально, аудио не отправляется в облако.
- Управление компьютером использует подтверждения и белый список приложений; не публикуйте журналы `~/.dsh/voice-actions.jsonl`, `voice-shots` и файл настроек `~/.dsh/voice-assistant.json`.

## 6. Проверка и разработка

- `npm run doctor` — все пункты должны быть с ✔.
- Откройте «Валера» в DSH и проверьте статус/микрофон в отдельном окне.
- npm test (18 тестов); npm run doctor; сборка пакета: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-package.ps1.

## Лицензия

MIT. См. файл [LICENSE](LICENSE) в репозитории.
