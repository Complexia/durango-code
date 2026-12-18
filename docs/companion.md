# Companion for macOS

Companion is a floating assistant that stays above your other apps while Durango Code is running. You can close the project window and keep using the pet. Opening the pet never starts capture.

## Start a session

1. Sign in to a supported client under **Settings → Providers**. The default is GPT-6 Luna through Codex. You can also use Claude Haiku 5.5 through Claude Code or Gemini Helium through Antigravity.
2. Turn on **Settings → Companion → Show Companion** or choose **View → Toggle Companion**. Click the pet to open its bubble. Drag the pet or the bubble header to move it.
3. For a standalone question, type in **Ask without capture**. For a meeting, choose the model and capture source in the bubble. Select a meeting window to narrow what Companion sees. It doesn’t join the call.
4. Choose **Screen context**, **App audio** or **System audio**, and optionally **My microphone**. Turn off **Suggest replies** if you only want answers when you ask. **Hide from screen shares** is enabled by default so macOS hides the pet and bubbles from Zoom, Meet and screen recordings; turn it off if you want to capture Companion itself.
5. Click **Start live session**. The green dot and timer indicate live capture. Starting a new session clears the previous standalone chat.

A window limits the image to that window. App audio can include other windows or tabs belonging to the same app. A display includes all visible apps and system audio when those inputs are enabled.

## During a conversation

- Use **⌥ ⇧ Space** to focus the chat from another app. If the shortcut is already in use, click the pet. **Escape** collapses the bubble.
- Use **⌥ ⇧ ↩** during a live or paused session to immediately get a suggested answer and quick context without typing or leaving your current app. When minimized to the pet, the answer pops up without taking keyboard focus and includes a fresh screen image if screen context is on.
- Ask a follow-up, choose **Help me answer** or **Catch me up**, or open the transcript to check what was heard. A typed question takes priority over an automatic reply.
- A small decision or question detector runs on your Mac. It listens for questions and trade-offs in call audio. With call audio off, clear questions visible on screen can trigger a suggestion. Your own microphone adds context without triggering suggestions by itself.
- Minimize to the pet to keep listening. Suggested replies appear without taking keyboard focus and fade after 25 seconds. The lightbulb toggles suggestions. Dismiss a card with its close button or open it to continue the conversation.
- **Pause** stops capture and removes the screen image and recognized screen text. Recent speech and replies remain available for questions, and you can open **Capture settings** while paused to toggle inputs or pick another window without clearing the session. **Resume** reconnects to the selected source.
- **End** clears the session, including unsent text, and leaves the pet available. The power button turns off the pet. Capture does not restart automatically after a quit, lock or sleep.

## What leaves your Mac

Screen text recognition and English speech transcription run on the Mac. Companion keeps a rolling transcript and recent screen context in memory. It does not save recordings, screenshots, or chat history to a project. Preferences store the pet’s position, visibility, input switches, and model choice.

Each answer uses the selected provider’s local client and your signed-in account. The provider receives recent text relevant to the request, including earlier replies, recognized speech and screen text for enabled inputs. A direct question also includes the latest image when screen context is active and the client supports images. Automatic replies use text only and are limited to six requests per minute. The local client can initialize and check its account before a question arrives.

Inference uses the provider’s service and counts toward your usage. Review your provider’s data and billing settings before including sensitive content. Ending a session cannot retract a request already sent. Transcripts and answers can be inaccurate, especially with overlapping speakers or technical terms.

## Mac requirements and troubleshooting

- Screen context requires macOS 13 or later. Allow **Screen & System Audio Recording** in **System Settings → Privacy & Security** for window selection, screen context or call audio. Quit and reopen the app if macOS requests it.
- Live audio requires macOS 26 or later and Apple’s on-device English speech model. The first session can require a download. The microphone needs a separate permission only if you turn it on.
- A provider error can mute suggestions. Check the selected account under **Settings → Providers** and its usage limits. End the session to change providers. Companion does not fall back to another model or request your API key.
- For a quick check, share a non-sensitive slide in a test window, play a spoken question, and verify that the transcript and one suggested reply appear. Then pause, resume, and end the session. Check that reopening the pet shows an empty chat.
