plugins {
    id("com.android.application") version "9.2.0"
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.10"
}

val protocolAssets = layout.buildDirectory.dir("generated/phoneAssets")
val legalAssets = layout.buildDirectory.dir("generated/phoneNotices")
val iconResources = layout.buildDirectory.dir("generated/phoneIcons")
val web = file("../../web")
val protocol = tasks.register<Exec>("bundleSessionProtocol") {
    inputs.files(fileTree(web) {
        include("native/**", "src/**", "package-lock.json", "build-android.mjs")
    }, fileTree("../../../packages/bridge/cc-bridge/src"), fileTree("../../../shared") { include("**/*.ts") })
    val asset = protocolAssets.get().file("phone.js").asFile
    outputs.file(asset)
    workingDir(web)
    commandLine("node", "build-android.mjs", asset.absolutePath)
}
val icons = tasks.register<Sync>("copyAppIcons") {
    from("../../ios/Lite/Assets.xcassets") {
        include("NextingMark.imageset/mark.png", "AppIcon.appiconset/Icon.png")
        eachFile { path = if (name == "Icon.png") "drawable-nodpi/app_icon.png" else "drawable-nodpi/nexting_mark.png" }
        includeEmptyDirs = false
    }
    into(iconResources)
}
val notices = tasks.register<Sync>("copyCommunityNotices") {
    from("../../../LICENSE", "../../../NOTICE.md", "../../../docs/licenses/DEPENDENCIES.md")
    into(legalAssets.map { it.dir("licenses") })
}

android {
    namespace = "org.nexting.community"
    compileSdk { version = release(36) { minorApiLevel = 1 } }
    buildToolsVersion = "37.0.0"
    defaultConfig {
        applicationId = "org.nexting.community.android"
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }
    buildFeatures { compose = true }
    buildTypes {
        // A local key, no publisher credentials and no debugging access.
        create("personal") {
            initWith(getByName("release"))
            signingConfig = signingConfigs.getByName("debug")
            isDebuggable = false
            matchingFallbacks += "release"
        }
    }
    sourceSets.getByName("main") {
        assets.directories.add(protocolAssets.get().asFile.path)
        assets.directories.add(legalAssets.get().asFile.path)
        res.directories.add(iconResources.get().asFile.path)
    }
}
tasks.named("preBuild") { dependsOn(protocol, icons, notices) }

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.02.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.activity:activity-compose:1.8.2")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.4")
    implementation("androidx.webkit:webkit:1.15.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
