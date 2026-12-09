import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Same release key as the Android agent (~/.android/remotedesk-release.*,
// outside the repo): every APK must be signed with the same key, or Android
// refuses to install it over the previous one.
val signingProps = Properties().apply {
    val f = File(System.getProperty("user.home"), ".android/remotedesk-release.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

// ./gradlew assembleRelease -PrdServer=https://192.168.1.5:8790/ to try another relay.
val server = (project.findProperty("rdServer") as String?) ?: "https://remote.tuandv.id.vn/"

android {
    namespace = "vn.tuandv.remotedesk.viewer"
    compileSdk = 34

    defaultConfig {
        applicationId = "vn.tuandv.remotedesk.viewer"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "SERVER", "\"$server\"")
    }

    signingConfigs {
        if (signingProps.isNotEmpty()) {
            create("release") {
                storeFile = File(signingProps.getProperty("storeFile"))
                storePassword = signingProps.getProperty("storePassword")
                keyAlias = signingProps.getProperty("keyAlias")
                keyPassword = signingProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        // Plain http only in debug builds, for a test relay on this machine.
        debug {
            manifestPlaceholders["cleartext"] = "true"
        }
        release {
            manifestPlaceholders["cleartext"] = "false"
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}
