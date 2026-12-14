plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.rosetack.showcase"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.rosetack.showcase"
        minSdk = 24
        targetSdk = 35
        versionCode = 100
        versionName = "0.1.0"
    }

    buildTypes {
        release {
            // No signingConfig: assembleRelease emits an unsigned APK.
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}
