import { useEffect, useState } from "react";
import { Text } from "ink";

const frames = ["◐", "◓", "◑", "◒"];

export function Spinner(props: {
  active: boolean;
  label: string;
}) {
  const [frame, setFrame] = useState(0);

  useEffect(
    function () {
      if (!props.active) {
        return;
      }

      const timer = setInterval(function () {
        setFrame(function (oldFrame) {
          return (oldFrame + 1) % frames.length;
        });
      }, 120);

      return function () {
        clearInterval(timer);
      };
    },
    [props.active],
  );

  if (!props.active) {
    return <Text color="green">● {props.label}</Text>;
  }

  return (
    <Text color="yellow">
      {frames[frame]} {props.label}
    </Text>
  );
}
