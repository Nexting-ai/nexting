plugins { id("com.android.application") version "9.2.0" }
android {
    namespace = "org.agentcontrol.mobile"
    compileSdk { version = release(36) { minorApiLevel = 1 } }
    buildToolsVersion = "37.0.0"
    defaultConfig {
        applicationId = "org.agentcontrol.lite.example"
        minSdk = 26
        targetSdk = 35
        // Parent name of computer addresses from the connect service; one
        // label below it is accepted (e.g. "oss.example.com"). Empty: none.
        buildConfigField("String", "TUNNEL_ZONE", "\"\"")
    }
    buildFeatures { buildConfig = true }
}
dependencies {
    implementation("androidx.browser:browser:1.8.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
}
