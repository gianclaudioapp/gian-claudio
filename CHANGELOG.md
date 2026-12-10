# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.4.1] - 2026-12-10 · Paste & Polish

### Changed
- Everything done by Claude has the same icon as "Ask Claude" in the editor: proposing a commit message, the summaries of sandboxes and stashes, the coloring rules for a new format, resolving conflicts, and "Format the file" when Claude formats it.

### Fixed
- The preview of a pasted text or image (<kbd>Ctrl</kbd>+hover on its placeholder) showed only its title bar: a style meant for text boxes cut it to 38 pixels.
- In a resumed chat, a new paste showed and opened an older one: Claude Code numbers pastes from #1 again each time it starts, so the same number stood for both. The pastes of the current run now come first; the older ones only for placeholders of the earlier runs.

## [0.4.0] - 2026-12-10 · Hands On

### Added
- A file viewer inside the app, in a tab next to the chats, with syntax colors for many formats. It has find (<kbd>Ctrl</kbd>+<kbd>F</kbd>), go to line (<kbd>Ctrl</kbd>+<kbd>G</kbd>), wrapping of long lines (<kbd>Alt</kbd>+<kbd>Z</kbd>, on by default), and marks next to the lines changed since the last commit (added, changed, removed), also in a ruler on the right. When the file changes on the disk (Claude edits it), the tab reloads by itself: a spinner covers it meanwhile, and the line and scroll position stay where they were. A button opens the file with the default Windows app.
- Files open in the viewer from: <kbd>Ctrl</kbd>+click on a path in a terminal (`file.ts:42` opens on line 42), the files of the git chip, "Open file" in the stash and sandbox panels, and pasted texts and images. Documents, archives, programs and media still open with their Windows app.
- Images in the viewer are drawn with WebGL, with the sampling filter to pick: Nearest, Bilinear, Trilinear (mipmaps), Bicubic (Catmull-Rom and B-spline), Lanczos-3, Sharp bilinear, and the pixel-art upscalers Scale2x/EPX and xBR. Also: one channel at a time (R, G, B, alpha) in gray, a pixel grid from 800%, a checkerboard, light or dark background, <kbd>Ctrl</kbd>+wheel zoom around the mouse, dragging to move around, and the position and color of the pixel under the mouse (a click copies its hex). Filter and channels are remembered for each image; small images (up to 256 px a side) start with Nearest.
- <kbd>Ctrl</kbd>+<kbd>P</kbd> finds and opens any file of the current context's folders: first the ones opened lately, then the changed ones (<kbd>Shift</kbd>+<kbd>Enter</kbd> opens with the Windows app).
- Opening a file of a format the app doesn't know asks how to read it: the app proposes the closest known format from the content, with a live preview, or Claude writes coloring rules made for it (with the context's account), shown as a simple list that can be changed before saving. A box under the list asks Claude, in words, for more rules; dragging a rule into it asks Claude to change just that one. The choice applies to every file with that extension.
- Discarding changes from the git chip: a ↶ button on each file's row (confirmed on the row, saying what is lost), and "Discard all", which lists the files with checkboxes (new files apart, unchecked at first, since they get deleted). Staged changes are discarded too. A copy of the files is kept for a day, and "Undo" in the popup's footer puts them back.
- Tags from the git chip: "Tag" next to Branch proposes the name from the project's version (`package.json`, `Cargo.toml` or `tauri.conf.json`), puts it on the last commit, annotated when it has a message, and sends it to the remote too (on by default). It lists the latest tags, says which are only local and sends them with ↑. A name already used is refused, never overwritten.
- A differences view in the file viewer: the File / Differences toggle in the tab's bar, or <kbd>Ctrl</kbd>+right click on a file (in a terminal, the git chip, a stash or a sandbox) to open it there directly. Unified by default, side by side in a click; unchanged stretches are folded, changed words are highlighted, and <kbd>F7</kbd> / <kbd>Shift</kbd>+<kbd>F7</kbd> jump between the changes. A chat's file is compared with the last commit; a sandbox's with the main folder or with the last commit; a file of a stash with the folder's version, in its own tab.
- Editing in the file viewer: text files can now be changed and saved (<kbd>Ctrl</kbd>+<kbd>S</kbd>, or the save icon), keeping their encoding (UTF-8, BOM, UTF-16) and line endings. A dot on the tab and a mark next to each line say what isn't saved yet; closing the tab or quitting the app asks first (Save, Don't save, Cancel). Undo remembers up to 1000 steps. VS Code's keys and helpers: brackets and quotes closed by themselves, automatic indent, <kbd>Ctrl</kbd>+<kbd>/</kbd> to comment, several cursors (<kbd>Alt</kbd>+click, <kbd>Ctrl</kbd>+<kbd>D</kbd>), box selection (<kbd>Alt</kbd>+drag), folding, completion of the file's words, <kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd> to move a line, <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd> to copy it, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> to delete it, and Replace (<kbd>Ctrl</kbd>+<kbd>H</kbd>). A file of a stash stays read-only.
- "Format the file" (<kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd>, in the viewer's ⋯ menu) with the project's formatter (Prettier, rustfmt, gofmt, Ruff or Black); without one, Claude formats it with the context's account. It can be undone and doesn't save by itself.
- When a file with unsaved edits changes on the disk (Claude edits it, a `git pull`), the tab doesn't reload: it merges the disk's version with the edits. Changes to different lines are taken from both; where both changed the same lines, a conflict shows the two versions, to keep one, the other or both (or to edit by hand), and the bar above moves between them. "Ask Claude" resolves them, "Merge" ends the merge once there are none left, and saving never writes over a newer version on the disk.
- "Keep unsaved edits" (Settings → Files, off by default): unsaved edits, with their undo history, stay until saved or the tab is closed, also after quitting the app, which then doesn't ask about them. A file changed meanwhile is merged as above.
- "Ask Claude" in the editor (Ctrl+K): write what to do on the file, on the selected lines, the file's folder or the whole context. Claude changes only that file, and you watch it work; its proposal comes back in the text as changes to accept or discard one by one, each with a short title and why. Nothing goes to the disk until you save. If other files must change too, it says which and can start a chat in the context to do the whole job. "Apply Claude's changes at once" (Settings → Files, off by default) skips the review.
- Settings redone: groups with an index on the left that follows the scrolling, and a search (Ctrl+F) over titles, descriptions and shortcuts. New groups: "Editor and files" (how each extension opens and is read, wrapping, evergreen, Claude's changes at once), "Git" (the commit message's length to start with) and "Shortcuts": the app's keys, changeable (press the new combination; it warns when the keys are already the app's, Claude Code's or the editor's) and back to the defaults one by one or all together, the global one included. The terminal panel's side can be chosen there too.

### Changed
- Push from the git chip sends along the new annotated tags of the commits it pushes (`--follow-tags`): its tooltip says which ones before, the result after.
- The git chip's Commit, Stash, Branch and Tag buttons are icons, with their name in the tooltip.

### Fixed
- Committing from the git chip failed (`pathspec … did not match any files`) when a file deleted with `git rm` was among the picked ones.
- The preview of a pasted text could open below its placeholder and go out of the window: it now opens where it fits, and when neither side has room it takes the larger one and its text scrolls.

## [0.3.2-beta.1] - 2026-12-01 · Polish & Performance

### Added
- A beta channel for the app's updates: Settings → Updates, Stable or Beta. With Beta you are also offered the test versions as soon as they are out (published as GitHub pre-releases), and stable versions still arrive. A beta version shows a BETA badge at the top right (like DEV in development builds) and a label in About and Settings.
- The length of the commit message Claude proposes: S (the subject only), M (subject and a short body) or L (subject and a detailed body), next to "Propose" in the git chip's commit and in a sandbox's branch dialog, which now has "Propose" too. The last choice is remembered.

### Changed
- Tooltips are drawn by the app, in its own style and inside the window, instead of Windows' ones; they show sooner, and with the keyboard too.
- The app redraws far less often: the clock behind "x min ago" ticks every 15 seconds instead of twice a second, and a chat's "working" state follows its output directly.

### Fixed
- The submenus of the ⋯ menu (File, Edit, Help) opened cut off.

## [0.3.1] - 2026-12-01 · Stability & Performance

A stability release: fixes for data loss, freezes and rough edges found in a review of the whole app, plus git settings per repository.

### Added
- Git settings per repository, from a gear at the bottom right of the git chip's popup: author, commit signing, SSH key (the keys found in `~/.ssh`, or any file), remote, and the language of the commit messages Claude proposes. Each one starts from "as git" and shows what git would use. "Test connection" tries the remote with the settings before saving them. They are passed only to the git commands the app runs: the repository's and the global configuration don't change. SSH errors ("Public key authentication failed" and the like) now say what went wrong and where to pick the key.
- Sandboxes have their own git settings, copied from the repository's when detached and then separate, changed from the branch dialog.

### Changed
- Detaching a chat into a sandbox with its uncommitted changes now copies them instead of moving them: the original folder is never touched, so a failed detach or a sandbox thrown away can't lose them. The sandbox's panel lists only the work done in the sandbox.
- The commit view no longer edits the author and signing for one commit: it shows them, with a link to the git settings.
- A second launch of the app brings the running one forward instead of starting another.
- Ctrl+click on a program or script in a terminal (`.bat`, `.ps1`, `.exe`…) shows it in Explorer instead of running it.
- A copied (non-git) sandbox keeps folders like `src/build`: build output is left out only at the project's root.
- Popups, menus and dialogs: Escape closes only the topmost one and never reaches the terminal; dialogs keep the keyboard focus inside and give it back when they close; menus work with the arrow keys; popups stay inside the window.

### Fixed
- Applying a sandbox could stop halfway on an error, leaving the original folder half changed; it now works out every file first and writes each one whole. File names with accents broke Apply and the list of changes. With commit signing turned on in git, a sandbox's own bookkeeping commits failed.
- The app could freeze while writing to a terminal whose program stopped reading, and when reading long chats, which are now read in a stream.
- A terminal closed while starting kept listening to its process; a process that ended at once stayed registered; processes are now ended when the app quits.
- The Usage page reloaded twice a second and could never finish loading.
- Git push, pull and fetch could wait forever: they now stop after 5 minutes.
- Spinners that never stopped when Claude failed (stash summary, proposed messages); the logo that stayed forever when the app couldn't load its state.
- A new chat could start hidden, or twice, when its tab was closed while the old chat was being archived.
- Detailed summaries were cut at the first heading Claude wrote.
- The app's state, history and status files are written whole (no half-written file after a crash), and the previous state is kept as a backup.
- The preview of a pasted image could open off screen; the folders popup had wrong borders; the Cooking popup opened under the header's chips.
- Opening a pull request from a sandbox could wait forever on GitHub CLI: it now stops after 2 minutes.
- "Past chats" in the chat's ⋯ menu shows how many there are; the search shortcut in the sidebar was always in Italian; Escape while renaming a chat could still save the new name.
- Polling pauses while the window is hidden (the status that drives notifications keeps going).

## [0.3.0] - 2026-11-30 · Git in Hand

### Added
- Git actions in the git chip's popup. Commit, Stash and Branch open their own view (‹ goes back, × closes): commit picks its files, Claude can propose the message, author and signing can be changed for that commit only, and "Commit and push" does both. Stash puts the changes aside (new files too) and lists the stashes with Apply, Pop and Delete. Branch searches the local and remote branches, switches with a click, and creates one with the same type list as sandboxes (feature/, fix/…). Fetch, Pull (↓, fast-forward only) and Push (↑, or publishes a branch with no upstream) run with a click; the outcome shows at the bottom of the popup, with git's message in words and its details.
- Stashes with Claude's summary: right after a stash, Claude writes a title (unless you named it) and a short summary, kept with the stash. A click on a stash opens its detail beside the chat, like a sandbox's panel: where it was made, the summary (to update or write), the files with their diff, and Apply, Pop and Delete.
- While Claude works in the chat, Commit, Stash, Branch and Pull wait for it to finish; Fetch and Push stay available.

### Changed
- The git chip counts every change not committed yet, staged or not (before, only the unstaged ones), so the files staged from a terminal can be committed too.
- The chat header shows the working folder with the git chip right after it. With more folders, a "+N" part next to the working folder lists them all (hover, click or Enter), the working one first; a click opens a folder.
- Paste placeholders (`[Pasted text #N]`, `[Image #N]`) are drawn in the link color, so they stand out from the text around them.

## [0.2.1] - 2026-11-27

### Added
- Pasted texts and images in a chat: <kbd>Ctrl</kbd>+hover over a `[Pasted text #N]` or `[Image #N]` placeholder previews what was pasted, with Copy and Open; <kbd>Ctrl</kbd>+click opens it in the default editor or viewer. Works for sent messages too (also in resumed chats), reading what Claude Code saved.
- Git chip in the chat header, next to the working folder: the branch and the lines not staged yet (new files included). A click lists the files, with the commits to push or pull and the last commit; a click on a file opens it. Read only. Refreshed when the chat opens, when Claude ends a turn and when the app gets the focus back.
- When git refuses the working folder because another Windows user owns it ("dubious ownership"), the chat header says so as soon as the chat opens, and offers to mark the folder as safe (before, this was offered only when creating a sandbox).
- How many terminals are open: a badge on the Terminal button, and a count next to the chat in the sidebar.

### Fixed
- A sandbox tab kept its sandbox icon only while idle: when Claude worked or waited, the state dot replaced it. The icon now stays, with the dot on its corner.

## [0.2.0] - 2026-11-26

### Added
- Terminal panel next to Claude: plain shells in the context's working folder, one tab each, below or beside the chat. <kbd>Ctrl</kbd> + the key above <kbd>Tab</kbd> shows or hides it. Shells keep running while you switch contexts.
- Each context picks its shell: PowerShell, PowerShell 7, Git Bash, Command Prompt or WSL (the ones installed).
- Sandboxes: detach a chat at any point into its own folder (a git worktree with no branch, or a copy of a plain folder). The chat keeps its whole history; the original stays where it was. Uncommitted changes can move along, and you pick which files ignored by git to copy (dependencies and build folders are left out).
- A context's Sandboxes page (from its ⋯ menu or right-click): state of each sandbox and the files it changed; a click reopens it.
- A sandbox's "What was done here" panel: new, modified and deleted files with their diff, Claude's summary, and "Apply to the context's folder" (uncommitted changes; files changed on both sides are merged with conflict markers).
- From a git sandbox: create a branch (feature/, fix/, hotfix/…) with a commit of its changes, without touching the context's folder. Claude proposes the message; author and signing can be changed for that commit only; optional push and pull request (GitHub CLI). Later commits go on the same branch.
- A sandbox's chat is copied as if it had always been in the sandbox folder, so Claude works there without commenting on the move.
- "Cooking" in the title bar (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd>): every chat that is working or waiting for you, in all contexts and sandboxes, with what Claude is doing or asking; a click opens it.
- Folder chips in the chat header open their folder.

### Changed
- The chat header's buttons are icons, with their text in a tooltip; "New chat" uses the accent color.
- The update dialog shows the release notes formatted, with links opening in the browser.

## [0.1.1] - 2026-11-25

### Added
- App menu behind the ☰ button next to the logo: File, Edit, View, Window and Help, keyboard friendly. <kbd>F11</kbd> toggles full screen.
- Help ▸ About Gian Claudio: app and Claude Code versions, update check, project links.
- Links in the terminal: hold <kbd>Ctrl</kbd> over a file path or URL to highlight it, <kbd>Ctrl</kbd>+click to open it with its default program. Paths with spaces and paths relative to the working folder work too.
- Chat header: separate rings for the 5-hour session limit and the chat's context, and the context split into base (instructions, tools, memory), conversation and free space.

### Changed
- "New context" has its own row in the sidebar.
- "New chat" explains in a tooltip why it is disabled while Claude works.
- Development builds run side by side with the installed app: their own data folder, a DEV badge, and the window's × quits instead of hiding to the tray.

## [0.1.0] - 2026-11-25

### Added
- Contexts: folders, an account and a name, with one current chat that resumes when the app reopens.
- Several Claude accounts used side by side, each with its own Claude Code configuration folder.
- Chat history with summaries written by Claude, important chats, a read-only view and search.
- Status dots and Windows notifications from Claude Code hooks.
- Usage ring (plan limits and context fill) and a Usage page per account.
- Terminal comforts: copy and paste, screenshot paste, drag and drop, adjustable text size.
- Tray icon, start with Windows, global shortcut <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>G</kbd>.
- Claude Code install and update checks.
- English and Italian interface.
- In-app updates: the app checks GitHub releases at startup and installs new versions with one click.
- Per-user installer (no admin rights needed).
