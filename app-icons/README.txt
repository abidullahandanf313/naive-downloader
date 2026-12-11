Naive app icons (fire and ice heart).

apple-devices/AppIcon.appiconset            -> drag into Xcode Assets.xcassets (iOS, macOS, watchOS)
apple-devices/Messages Icon.stickersiconset -> iMessage app icon set
android/                                    -> copy mipmap-*, drawable and mipmap-anydpi-v26 into app/src/main/res; playstore-icon.png is the 512px Play Store icon

Note: the artwork is a transparent heart. Apple requires an opaque App Store icon, so before you submit to the App Store put the heart on a solid or gradient background (public/icon-512.png in the web app shows one way).
