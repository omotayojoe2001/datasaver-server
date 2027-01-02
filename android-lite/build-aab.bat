@echo off
setlocal enabledelayedexpansion

set ANDROID_HOME=C:\Android\sdk
set BUILD_TOOLS=%ANDROID_HOME%\build-tools\35.0.0
set PLATFORM=%ANDROID_HOME%\platforms\android-36\android.jar

set PROJECT=c:\Users\user\Pictures\dataapp\android-lite
set SRC=%PROJECT%\src
set RES=%PROJECT%\res
set GEN=%PROJECT%\gen
set BIN=%PROJECT%\bin
set OUT=%PROJECT%\out
set BUNDLETOOL=%PROJECT%\tools\bundletool.jar
set BILLING_JAR=%PROJECT%\libs\billing-extracted\classes.jar
set KEYSTORE=%PROJECT%\release.keystore
set KEY_ALIAS=datasaver-release
set KEY_PASS=AcornDataSaver2026

echo === DataSaver Play Store AAB Builder ===
echo.

if not exist "%BUNDLETOOL%" (
    echo ERROR: bundletool.jar not found at %BUNDLETOOL%
    exit /b 1
)
if not exist "%KEYSTORE%" (
    echo ERROR: release.keystore not found at %KEYSTORE%
    exit /b 1
)

echo [1/7] Cleaning...
if exist "%GEN%" rmdir /s /q "%GEN%"
if exist "%BIN%" rmdir /s /q "%BIN%"
if not exist "%OUT%" mkdir "%OUT%"
mkdir "%GEN%"
mkdir "%BIN%"
mkdir "%BIN%\classes"
mkdir "%BIN%\module"
mkdir "%BIN%\module\manifest"
mkdir "%BIN%\module\dex"

echo [2/7] Compiling resources with aapt2...
"%BUILD_TOOLS%\aapt2.exe" compile --dir "%RES%" -o "%BIN%\res.zip"
if errorlevel 1 (
    echo ERROR: aapt2 compile failed
    exit /b 1
)

echo [3/7] Linking proto-format APK and R.java...
"%BUILD_TOOLS%\aapt2.exe" link --proto-format -o "%BIN%\base-proto.apk" -I "%PLATFORM%" --manifest "%PROJECT%\AndroidManifest.xml" --min-sdk-version 21 --target-sdk-version 36 --version-code 5 --version-name 1.4.0 --java "%GEN%" -R "%BIN%\res.zip" --auto-add-overlay
if errorlevel 1 (
    echo ERROR: aapt2 link failed
    exit /b 1
)

echo [4/7] Compiling Java...
javac -source 1.8 -target 1.8 -classpath "%PLATFORM%;%BILLING_JAR%" -d "%BIN%\classes" "%SRC%\com\datasaver\MainActivity.java" "%SRC%\com\datasaver\DataSaverService.java" "%SRC%\com\datasaver\DataSaverVpnService.java" "%SRC%\com\datasaver\BootReceiver.java" "%SRC%\com\datasaver\NotificationReceiver.java" "%SRC%\com\datasaver\NotificationPollService.java" "%SRC%\com\datasaver\NotificationsActivity.java" "%GEN%\com\datasaver\R.java"
if errorlevel 1 (
    echo ERROR: javac failed
    exit /b 1
)

echo [5/7] Converting to DEX...
set CLASSFILES=
for %%f in ("%BIN%\classes\com\datasaver\*.class") do set CLASSFILES=!CLASSFILES! "%%f"
call "%BUILD_TOOLS%\d8.bat" --release --output "%BIN%\module\dex" --lib "%PLATFORM%" %CLASSFILES% "%BILLING_JAR%"
if errorlevel 1 (
    echo ERROR: d8 failed
    exit /b 1
)

echo [6/7] Building Android App Bundle (.aab)...
powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('%BIN%\base-proto.apk', '%BIN%\extracted'); Move-Item '%BIN%\extracted\AndroidManifest.xml' '%BIN%\module\manifest\AndroidManifest.xml' -Force; if (Test-Path '%BIN%\extracted\res') { Move-Item '%BIN%\extracted\res' '%BIN%\module\res' -Force }; if (Test-Path '%BIN%\extracted\resources.pb') { Move-Item '%BIN%\extracted\resources.pb' '%BIN%\module\resources.pb' -Force }; if (Test-Path '%OUT%\datasaver-release.aab') { Remove-Item '%OUT%\datasaver-release.aab' -Force }"
if errorlevel 1 (
    echo ERROR: preparing base module directory failed
    exit /b 1
)
jar -cMf "%BIN%\base.zip" -C "%BIN%\module" .
if errorlevel 1 (
    echo ERROR: creating base.zip failed
    exit /b 1
)

java -jar "%BUNDLETOOL%" build-bundle --modules="%BIN%\base.zip" --output="%OUT%\datasaver-release.aab"
if errorlevel 1 (
    echo ERROR: bundletool build-bundle failed
    exit /b 1
)

echo [7/7] Signing AAB with production release keystore...
jarsigner -verbose -sigalg SHA256withRSA -digestalg SHA-256 -keystore "%KEYSTORE%" -storepass "%KEY_PASS%" -keypass "%KEY_PASS%" "%OUT%\datasaver-release.aab" "%KEY_ALIAS%"
if errorlevel 1 (
    echo ERROR: jarsigner failed
    exit /b 1
)

echo.
echo ========================================
echo   AAB BUILD SUCCESSFUL!
echo   AAB: %OUT%\datasaver-release.aab
echo ========================================
