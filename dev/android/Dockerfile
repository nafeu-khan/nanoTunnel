# Android build toolchain (on top of the desktop toolchain). Building only: no emulator.
FROM nanotunnel-toolchain
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      openjdk-17-jdk-headless unzip \
 && rm -rf /var/lib/apt/lists/*
ENV ANDROID_HOME=/opt/android-sdk JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
ENV NDK_HOME=$ANDROID_HOME/ndk/27.2.12479018 \
    PATH=$PATH:/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools
RUN mkdir -p $ANDROID_HOME/cmdline-tools \
 && curl -fsSL -o /tmp/clt.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip \
 && unzip -q /tmp/clt.zip -d $ANDROID_HOME/cmdline-tools && mv $ANDROID_HOME/cmdline-tools/cmdline-tools $ANDROID_HOME/cmdline-tools/latest \
 && rm /tmp/clt.zip \
 && yes | sdkmanager --licenses >/dev/null \
# 37 must match compileSdk/targetSdk in src-tauri/gen/android/app/build.gradle.kts;
# 36 is what the Tauri plugin libraries build against (else Gradle downloads it every build)
 && sdkmanager "platform-tools" "platforms;android-37.0" "build-tools;37.0.0" "platforms;android-36" "build-tools;36.0.0" "ndk;27.2.12479018" >/dev/null \
 && chmod -R a+rwX $ANDROID_HOME
RUN rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android i686-linux-android \
 && chmod -R a+rwX /opt/rustup /opt/cargo
# Gradle (Java) tries IPv6 first; Docker bridge networks usually have no IPv6 route, so its
# downloads time out after 10 s ("Downloading ... gradle-*-bin.zip failed: timeout").
ENV JAVA_TOOL_OPTIONS=-Djava.net.preferIPv4Stack=true
