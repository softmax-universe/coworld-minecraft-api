# Local copy of the minecraft-api server. It downloads the same Paper and
# plugin files and uses the same config as the EC2 box (see ../server).
# Build from the repo root:  docker compose -f local/compose.yaml up --build
FROM amazoncorretto:25

RUN dnf install -y tar gzip && dnf clean all

COPY server /src/server
RUN /src/server/fetch.sh /opt/minecraft-api \
 && mv /opt/minecraft-api/craftmax-runtime /usr/local/lib/craftmax \
 && cp /opt/minecraft-api/plugins/CraftMax.jar /usr/local/lib/craftmax/
ENV CRAFTMAX_RUNTIME=/usr/local/lib/craftmax

WORKDIR /opt/minecraft-api
EXPOSE 25565
CMD ["sh", "-ec", "cp /usr/local/lib/craftmax/CraftMax.jar plugins/CraftMax.jar && exec ./start.sh"]
