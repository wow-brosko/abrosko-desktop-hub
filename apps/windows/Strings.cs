// ABrosko Desktop Hub - all user-facing text, EN and RU, in one place.
// This file is UTF-8 (Cyrillic literals). Build-DesktopHub.ps1 reads it explicitly as UTF-8.
// C# 5 / .NET Framework 4.x.
namespace ABrosko.DesktopHub
{
    using System.Collections.Generic;
    using System.Globalization;

    internal static class L
    {
        public static string Lang = "en";

        public static CultureInfo Culture
        {
            get { return CultureInfo.GetCultureInfo(Lang == "ru" ? "ru-RU" : "en-US"); }
        }

        public static string T(string key)
        {
            string v;
            if (Lang == "ru" && Ru.TryGetValue(key, out v)) return v;
            if (En.TryGetValue(key, out v)) return v;
            return key;
        }

        public static string F(string key, object arg)
        {
            return string.Format(Culture, T(key), arg);
        }

        private static readonly Dictionary<string, string> En = new Dictionary<string, string>
        {
            { "app.title", "ABrosko Desktop Hub" },
            { "nav.label", "Sections" },
            { "nav.current", "Current section" },
            { "nav.overview", "Overview" },
            { "nav.telegram", "Telegram route" },
            { "nav.codex", "Codex route" },
            { "nav.integrations", "Integrations" },
            { "nav.delivery", "Delivery" },
            { "nav.settings", "Settings" },
            { "nav.onboarding", "Getting started" },

            { "overview.lead", "What is saved on this computer. This window is not connected to a runtime, so live state is shown as unknown." },
            { "overview.file", "Settings file" },
            { "overview.file.state", "State" },
            { "overview.file.path", "Location" },
            { "overview.file.modified", "Last changed" },
            { "overview.components", "Components" },
            { "file.missing", "Not created" },
            { "file.ok", "Loaded, schema version 1" },
            { "file.invalid", "Cannot be used" },
            { "file.unreadable", "Cannot be read" },
            { "col.config", "Configuration" },
            { "col.runtime", "Runtime state" },
            { "state.unknown", "Unknown" },
            { "state.none", "Not available yet" },
            { "state.runtimeUnknown", "Unknown - no runtime connected" },
            { "state.pending", "Pending - runtime not connected" },
            { "state.enabledCfg", "Enabled in configuration" },
            { "state.disabledCfg", "Disabled in configuration" },
            { "state.notCreated", "Not saved yet" },
            { "state.incomplete", "Enabled, route key missing" },
            { "comp.telegram", "Telegram route" },
            { "comp.codex", "Codex route" },
            { "comp.sub2api", "sub2api gateway" },
            { "comp.automation", "Automation" },
            { "comp.delivery", "Delivery" },

            { "notice.missing", "The settings file has not been created yet. Nothing is written until you save." },
            { "notice.resolve", "Saving is turned off so the file is not overwritten. Open Settings to reload it or set it aside." },
            { "notice.dropped", "The file contains {0} field(s) this version does not know. They will be removed on the next save; the previous file is kept as settings.json.bak." },
            { "notice.runtimePending", "Runtime pending: this window only edits the configuration on disk. Nothing is started, connected or sent from here." },

            { "telegram.lead", "Configuration of the Telegram route. No connection to Telegram is made from this window." },
            { "codex.lead", "Configuration of the Codex route. No Codex process is started or inspected from this window." },
            { "integrations.lead", "Integrations known to the hub. None of them has a runtime connected to this window yet." },
            { "delivery.lead", "How delivery should behave once a runtime is connected." },
            { "settings.lead", "Language, appearance and the settings file on this computer." },
            { "onboarding.lead", "Three short steps. Nothing leaves this computer." },

            { "field.enableCfg", "Enable in configuration" },
            { "field.routeKey", "Route key" },
            { "field.routeKey.hint", "1-100 characters: Latin letters, digits, dot, underscore, colon, hyphen. Required when the route is enabled." },
            { "field.tokenRef", "Token reference (not the token itself)" },
            { "field.tokenRef.hint", "Name under which the token is kept elsewhere, for example an environment variable name. Up to 48 characters. Tokens and passwords are not accepted here and are never stored." },
            { "field.homePath", "Codex home folder (optional)" },
            { "field.homePath.hint", "Local path starting with a drive letter. Only the text is saved; the folder is not opened or scanned." },
            { "action.browse", "Browse..." },
            { "browse.title", "Choose the Codex home folder" },

            { "sub2api.desc", "Gateway tunnel adapter." },
            { "automation.desc", "Auto-continue and notifications. Detailed automation rules are kept by the automation module and are not edited here." },

            { "delivery.notify", "Notify about delivery errors" },
            { "delivery.attempts", "Maximum attempts (1-10)" },
            { "delivery.retry", "Delay between attempts, seconds (5-3600)" },
            { "delivery.unknown", "Queue and delivery history are unknown: no runtime is connected to this window." },

            { "settings.appearance", "Appearance and behaviour" },
            { "settings.language", "Language" },
            { "settings.theme", "Theme" },
            { "theme.system", "Follow Windows" },
            { "theme.light", "Light" },
            { "theme.dark", "Dark" },
            { "settings.tray", "Keep running in the notification area when the window is closed" },
            { "settings.fileSection", "Settings file" },
            { "settings.keys", "Keyboard" },
            { "settings.keys.text", "Ctrl+1 to Ctrl+7 open a section. F6 moves between the section list and the page. Ctrl+S saves the current page." },
            { "action.openFolder", "Open folder" },
            { "action.reload", "Reload from disk" },
            { "action.setAside", "Set the file aside and start new" },
            { "setAside.confirm", "The current settings file will be renamed and kept in the same folder. A new file is created only when you save. Continue?" },
            { "setAside.done", "Renamed to: {0}" },
            { "setAside.fail", "The file could not be renamed. Nothing was changed." },
            { "reload.done", "Reloaded from disk." },
            { "folder.missing", "The folder does not exist yet. It is created on the first save." },

            { "action.save", "Save to settings.json" },
            { "save.ok", "Saved at {0}." },
            { "save.hint", "Writes to:" },

            { "err.blocked", "Not saved: the existing settings file cannot be used. Open Settings to reload it or set it aside." },
            { "err.changed", "Not saved: the file was changed outside this window. Open Settings and reload from disk first." },
            { "err.write", "Not saved: the file could not be written. The previous file is unchanged." },
            { "err.read", "The settings file exists but could not be read." },
            { "err.parse", "The settings file is not valid JSON." },
            { "err.schema", "The settings file has no schemaVersion 1." },
            { "err.secret", "A value looks like a password or token. Secrets are not accepted; enter a reference name instead." },
            { "err.type", "The settings file has a value of the wrong type." },
            { "err.tooLarge", "The settings file is larger than expected and was not read." },
            { "err.routeKey", "Route key: use 1-100 Latin letters, digits, dot, underscore, colon or hyphen." },
            { "err.routeRequired", "Enter a route key before enabling the route." },
            { "err.ref", "Token reference: start with a letter or underscore; up to 48 letters, digits, dot, underscore or hyphen." },
            { "err.path", "Folder: enter a local path that starts with a drive letter, for example D:\\Folder." },
            { "err.range", "A number is outside the allowed range." },
            { "err.lang", "Unsupported language value." },
            { "error.unexpected", "An unexpected error occurred. Unsaved changes on this page may be lost." },

            { "confirm.discard", "This page has unsaved changes. Discard them?" },
            { "tray.open", "Open" },
            { "tray.settings", "Settings" },
            { "tray.exit", "Exit" },
            { "tray.balloon", "The hub window is hidden. Use this icon to open it or to exit." },

            { "onboarding.step1", "1. Language" },
            { "onboarding.lang.note", "Applied to this window right away. It is written to disk with the next save." },
            { "onboarding.step2", "2. What is stored" },
            { "onboarding.stored", "One local file with non-secret settings: language, theme, route keys, reference names and delivery options. Passwords and tokens are not accepted and not stored. This application sends no network requests." },
            { "onboarding.step3", "3. Create the settings file" },
            { "onboarding.create.note", "Creates the file with everything turned off. Routes, integrations and delivery are configured in their own sections afterwards." },
            { "action.create", "Create settings.json" },
            { "action.finish", "Finish setup" },
            { "onboarding.done", "Setup is complete. The settings file exists and can be edited in the other sections." }
        };

        private static readonly Dictionary<string, string> Ru = new Dictionary<string, string>
        {
            { "nav.label", "Разделы" },
            { "nav.current", "Текущий раздел" },
            { "nav.overview", "Обзор" },
            { "nav.telegram", "Маршрут Telegram" },
            { "nav.codex", "Маршрут Codex" },
            { "nav.integrations", "Интеграции" },
            { "nav.delivery", "Доставка" },
            { "nav.settings", "Настройки" },
            { "nav.onboarding", "Первый запуск" },

            { "overview.lead", "Что сохранено на этом компьютере. Окно не подключено к среде выполнения, поэтому текущее состояние показано как неизвестное." },
            { "overview.file", "Файл настроек" },
            { "overview.file.state", "Состояние" },
            { "overview.file.path", "Расположение" },
            { "overview.file.modified", "Последнее изменение" },
            { "overview.components", "Компоненты" },
            { "file.missing", "Не создан" },
            { "file.ok", "Загружен, версия схемы 1" },
            { "file.invalid", "Не может быть использован" },
            { "file.unreadable", "Не удаётся прочитать" },
            { "col.config", "Конфигурация" },
            { "col.runtime", "Состояние выполнения" },
            { "state.unknown", "Неизвестно" },
            { "state.none", "Пока нет" },
            { "state.runtimeUnknown", "Неизвестно - среда выполнения не подключена" },
            { "state.pending", "Ожидает - среда выполнения не подключена" },
            { "state.enabledCfg", "Включено в конфигурации" },
            { "state.disabledCfg", "Выключено в конфигурации" },
            { "state.notCreated", "Ещё не сохранено" },
            { "state.incomplete", "Включено, ключ маршрута не задан" },
            { "comp.telegram", "Маршрут Telegram" },
            { "comp.codex", "Маршрут Codex" },
            { "comp.sub2api", "Шлюз sub2api" },
            { "comp.automation", "Автоматизация" },
            { "comp.delivery", "Доставка" },

            { "notice.missing", "Файл настроек ещё не создан. До сохранения ничего не записывается." },
            { "notice.resolve", "Сохранение отключено, чтобы файл не был перезаписан. Откройте «Настройки», чтобы перечитать его или отложить." },
            { "notice.dropped", "В файле есть неизвестные этой версии поля: {0}. При следующем сохранении они будут удалены; прежний файл останется как settings.json.bak." },
            { "notice.runtimePending", "Среда выполнения ожидается: это окно только изменяет конфигурацию на диске. Отсюда ничего не запускается, не подключается и не отправляется." },

            { "telegram.lead", "Конфигурация маршрута Telegram. Подключение к Telegram из этого окна не выполняется." },
            { "codex.lead", "Конфигурация маршрута Codex. Процесс Codex из этого окна не запускается и не проверяется." },
            { "integrations.lead", "Интеграции, известные хабу. Ни у одной пока нет среды выполнения, подключённой к этому окну." },
            { "delivery.lead", "Как должна вести себя доставка, когда среда выполнения будет подключена." },
            { "settings.lead", "Язык, оформление и файл настроек на этом компьютере." },
            { "onboarding.lead", "Три коротких шага. Ничего не покидает этот компьютер." },

            { "field.enableCfg", "Включить в конфигурации" },
            { "field.routeKey", "Ключ маршрута" },
            { "field.routeKey.hint", "1-100 символов: латинские буквы, цифры, точка, подчёркивание, двоеточие, дефис. Обязателен, если маршрут включён." },
            { "field.tokenRef", "Ссылка на токен (не сам токен)" },
            { "field.tokenRef.hint", "Имя, под которым токен хранится в другом месте, например имя переменной окружения. До 48 символов. Токены и пароли здесь не принимаются и никогда не сохраняются." },
            { "field.homePath", "Домашняя папка Codex (необязательно)" },
            { "field.homePath.hint", "Локальный путь, начинающийся с буквы диска. Сохраняется только текст; папка не открывается и не просматривается." },
            { "action.browse", "Обзор..." },
            { "browse.title", "Выберите домашнюю папку Codex" },

            { "sub2api.desc", "Адаптер туннеля шлюза." },
            { "automation.desc", "Автопродолжение и уведомления. Подробные правила автоматизации хранит модуль автоматизации, здесь они не редактируются." },

            { "delivery.notify", "Уведомлять об ошибках доставки" },
            { "delivery.attempts", "Максимум попыток (1-10)" },
            { "delivery.retry", "Пауза между попытками, секунды (5-3600)" },
            { "delivery.unknown", "Очередь и история доставки неизвестны: среда выполнения к этому окну не подключена." },

            { "settings.appearance", "Оформление и поведение" },
            { "settings.language", "Язык" },
            { "settings.theme", "Тема" },
            { "theme.system", "Как в Windows" },
            { "theme.light", "Светлая" },
            { "theme.dark", "Тёмная" },
            { "settings.tray", "Оставаться в области уведомлений при закрытии окна" },
            { "settings.fileSection", "Файл настроек" },
            { "settings.keys", "Клавиатура" },
            { "settings.keys.text", "Ctrl+1 - Ctrl+7 открывают раздел. F6 переключает между списком разделов и страницей. Ctrl+S сохраняет текущую страницу." },
            { "action.openFolder", "Открыть папку" },
            { "action.reload", "Перечитать с диска" },
            { "action.setAside", "Отложить файл и начать заново" },
            { "setAside.confirm", "Текущий файл настроек будет переименован и останется в той же папке. Новый файл появится только после сохранения. Продолжить?" },
            { "setAside.done", "Переименован в: {0}" },
            { "setAside.fail", "Не удалось переименовать файл. Ничего не изменено." },
            { "reload.done", "Перечитано с диска." },
            { "folder.missing", "Папки ещё нет. Она создаётся при первом сохранении." },

            { "action.save", "Сохранить в settings.json" },
            { "save.ok", "Сохранено в {0}." },
            { "save.hint", "Запись в:" },

            { "err.blocked", "Не сохранено: существующий файл настроек нельзя использовать. Откройте «Настройки», чтобы перечитать его или отложить." },
            { "err.changed", "Не сохранено: файл был изменён вне этого окна. Откройте «Настройки» и сначала перечитайте его с диска." },
            { "err.write", "Не сохранено: не удалось записать файл. Прежний файл не изменён." },
            { "err.read", "Файл настроек существует, но прочитать его не удалось." },
            { "err.parse", "Файл настроек не является корректным JSON." },
            { "err.schema", "В файле настроек нет schemaVersion 1." },
            { "err.secret", "Значение похоже на пароль или токен. Секреты не принимаются; укажите имя ссылки." },
            { "err.type", "В файле настроек есть значение неверного типа." },
            { "err.tooLarge", "Файл настроек больше ожидаемого и не был прочитан." },
            { "err.routeKey", "Ключ маршрута: 1-100 латинских букв, цифр, точек, подчёркиваний, двоеточий или дефисов." },
            { "err.routeRequired", "Укажите ключ маршрута, прежде чем включать маршрут." },
            { "err.ref", "Ссылка на токен: начинается с буквы или подчёркивания; до 48 латинских букв, цифр, точек, подчёркиваний или дефисов." },
            { "err.path", "Папка: укажите локальный путь, начинающийся с буквы диска, например D:\\Folder." },
            { "err.range", "Число вне допустимого диапазона." },
            { "err.lang", "Неподдерживаемое значение языка." },
            { "error.unexpected", "Произошла непредвиденная ошибка. Несохранённые изменения на этой странице могут быть потеряны." },

            { "confirm.discard", "На этой странице есть несохранённые изменения. Отменить их?" },
            { "tray.open", "Открыть" },
            { "tray.settings", "Настройки" },
            { "tray.exit", "Выход" },
            { "tray.balloon", "Окно хаба скрыто. Через этот значок его можно открыть или завершить работу." },

            { "onboarding.step1", "1. Язык" },
            { "onboarding.lang.note", "Применяется к окну сразу. На диск записывается при следующем сохранении." },
            { "onboarding.step2", "2. Что сохраняется" },
            { "onboarding.stored", "Один локальный файл с несекретными настройками: язык, тема, ключи маршрутов, имена ссылок и параметры доставки. Пароли и токены не принимаются и не сохраняются. Приложение не отправляет сетевых запросов." },
            { "onboarding.step3", "3. Создание файла настроек" },
            { "onboarding.create.note", "Создаёт файл, в котором всё выключено. Маршруты, интеграции и доставка затем настраиваются в своих разделах." },
            { "action.create", "Создать settings.json" },
            { "action.finish", "Завершить настройку" },
            { "onboarding.done", "Настройка завершена. Файл настроек существует, его можно изменять в остальных разделах." }
        };
    }
}
