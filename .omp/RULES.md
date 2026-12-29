# 3D CT 촬영 시뮬레이터 · 작업 규칙

- 공개 저장소: christian289-playground/dotnetwasm-ct. GitHub CLI와 원격 git 작업 전에 환경 변수 GH_TOKEN/GITHUB_TOKEN을 해제하고 gh api user --jq .login으로 christian289 확인, 다르면 gh auth switch -u christian289. 한국어로 결과를 보고한다.
- 커밋은 관례형 접두사와 한글 요약으로 쓴다. 요청한 배포 범위에서 검증 후 master로 한 번만 푸시한다. 강제 푸시, 검사 우회, 브랜치 보호 완화 금지.

## 사용 기술과 역할

- .NET 11(net11.0) WebAssembly로 C# 계산을 실행한다. Blazor 없이 Microsoft.NET.Sdk.WebAssembly와 JSExport로 연결한다. Three.js가 화면과 입출력, Sculta WASM이 실제 형상 생성, NVIDIA SimReady GLB가 대상 물체를 담당한다.
- 독립 앱이며 목록은 https://christian289-playground.github.io/dotnetwasm-toy/ 이다. 이 저장소만 빌드·배포한다.

## 구현 방식

- src/는 .NET 프로젝트, web/는 esbuild 브라우저 모듈, src/wwwroot/는 정적 화면·모형이다. npm ci --ignore-scripts → npm run build → npm test 후 필요시 npm start 로 /dotnetwasm-ct/를 확인한다. GitHub Actions는 검사된 artifacts/site/를 Jekyll 없이 Pages에 직접 게시한다. _framework 누락 금지.
- 자산과 WASM은 상대 경로, 대량 자료는 픽셀별 호출 대신 버퍼로 일괄 전달한다. SimReady 원저작자 NVIDIA, codepawl 변환 출처, CC BY 4.0 링크 및 변경 내역을 유지한다.
- src/Voxelizer.cs는 닫힌 삼각형 망을 수직선 교차의 감김수로 채워 복셀별 포함 비율을 구한다. src/Scanner.cs는 평행 빔 선적분(Joseph 방식), 광자 잡음, 필터, 역투영, 오차 계산을 맡는다. 부피 배열은 높이가 가장 빠른 축이고 SIMD 4칸 단위라 단면 수는 4의 배수여야 한다.
- 계산 결과는 고정(pinned) 버퍼 주소를 받아 runtime.localHeapViewF32()로 바로 읽는다. 힙이 커지면 이전 뷰가 무효가 되므로 뷰를 저장해 두지 않는다.
- web/specimens.js가 시편, 가정 감쇠 계수, Sculta 결함·분해능 블록 코드를, web/stage.js가 3D 장치와 복원 입체 셰이더를, web/app.js가 화면 흐름을 맡는다. 길이는 mm, 감쇠 계수는 cm⁻¹이다. 회전각 부호는 Scanner.Project와 Three.js 회전판이 같아야 한다.
- 시편이나 촬영 조건이 바뀌면 이전 측정을 지운다. 필터만 바꾸면 저장된 투영으로 다시 복원한다.

## 기술적 한계

- 비의료 교육용이다. 인체·임상 용도로 확장하지 않는다. 평행 단색 빔만 계산하며 산란, 빔 경화, 원뿔 빔은 없다. 투영과 복원이 같은 격자를 써서 실제보다 오차가 작게 나온다는 설명을 화면에 유지한다.
- 감쇠 계수는 가정값이다. 앰풀 라벨처럼 열린 면은 부피가 없어 촬영에서 제외한다.

- GitHub Pages는 정적 호스팅이다. 서버, 교차 출처 격리 헤더, 공유 메모리에 의존하지 않는다. .NET은 단일 스레드로 실행하고 별도 Worker는 메시지로 통신한다. 사용자 자료는 브라우저 안에서만 처리한다.
- WebGL 2 지원 브라우저가 필요하다. 변환된 모형과 단순화된 시뮬레이션은 실제 물체의 정밀 측정·판정을 대신하지 않는다.
