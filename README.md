# 세비야 오디오 가이드

세비야 산타크루스 → 스페인 광장 → 마리아 루이사 공원 도보 경로용 한국어 모바일 오디오 가이드. 서버 없이 동작하는 정적 사이트.

- `guide-data.js` — 장소·대본·경로 데이터. 장소의 `audio`에 `"audio/01.mp3"`처럼 경로를 넣으면 TTS 대신 MP3를 재생.
- `audio-player.js` — 재생 엔진(MP3 / Web Speech TTS)과 컨트롤러. 화면 코드와 분리.
- `audio/*.mp3` — Microsoft Edge 신경망 음성(ko-KR-SunHiNeural)으로 미리 만든 음성 파일.
- `index.html` — 화면.

사진: Wikimedia Commons (CC BY-SA), 출처는 페이지 하단에 표기.
